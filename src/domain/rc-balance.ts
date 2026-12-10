import { createHmac, timingSafeEqual } from 'node:crypto';
import { BPS_SCALE, ceilDiv, minorToDecimalString, toSafeNumber } from './money.js';
import type { Quote } from './model.js';

/**
 * reseller provider ("RC") wholesaler balance gate: pure rules (no I/O). Amounts are integer USD minor units
 * (cents). The RC balance is read by code; nothing here ever moves money (no top-ups, no refunds).
 */

// ---------------------------------------------------------------- entities

/** How an order of the gated product will be fulfilled, decided by code at quote time. */
export type FulfillmentMode = 'reserved' | 'pending_balance';
/** `cost_table`: OT_RC_COST_TABLE_JSON; `fallback_quote`: the quote's USD equivalent (sale price ≥ cost). */
export type CostSource = 'cost_table' | 'fallback_quote';
/** Which ETA the customer was shown with a pending_balance notice. */
export type ActivationEta = 'within_business_hours' | 'next_business_day';

/** One row per gated order (`rc_order_gates`). */
export interface RcOrderGate {
  orderId: string;
  mode: FulfillmentMode;
  costUsdMinor: number;
  /** cost × (1 + margin); the figure compared with the available balance and the caps. */
  requiredUsdMinor: number;
  costSource: CostSource;
  eta: ActivationEta | null;
  /** pending_balance only: when the customer accepted the activation notice (before the QR). */
  noticeAcceptedAt: Date | null;
  paidAt: Date | null;
  /** awaiting_balance: paid_at + 2 business hours. */
  slaDueAt: Date | null;
  awaitingSince: Date | null;
  slaBreachedAt: Date | null;
  activatedAt: Date | null;
  /** Set when the gate no longer counts toward the daily cap (reservation released/expired, order lapsed). */
  releasedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export const RESERVATION_STATUSES = ['active', 'consumed', 'released', 'expired'] as const;
export type ReservationStatus = (typeof RESERVATION_STATUSES)[number];

/** Part of the RC balance held for an order between quote and activation (`rc_reservations`). */
export interface RcReservation {
  id: string;
  orderId: string;
  amountUsdMinor: number;
  status: ReservationStatus;
  /** null = pinned (order paid): it no longer expires and is consumed or released by activation. */
  expiresAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export const RC_LEDGER_KINDS = [
  'reservation',
  'reservation_release',
  /** Intent row written BEFORE calling RC; unique per order (double-buy guard). */
  'rc_order_attempt',
  'rc_debit',
  'rc_debit_failed',
  'balance_snapshot',
  'manual_adjustment',
] as const;
export type RcLedgerKind = (typeof RC_LEDGER_KINDS)[number];

export interface RcLedgerEntryInput {
  orderId: string | null;
  kind: RcLedgerKind;
  amountUsdMinor: number;
  rcOrderId: string | null;
  balanceBeforeUsdMinor: number | null;
  balanceAfterUsdMinor: number | null;
  /** Reason code / source tag only (no PII, no provider payload). */
  detail: string | null;
  createdBy: string;
}

export interface RcLedgerEntry extends RcLedgerEntryInput {
  id: string;
  createdAt: Date;
}

/** Throttled alerts (at most once per interval, persisted): low balance, missing RC forward proxy. */
export const RC_ALERT_KINDS = ['balance_low', 'proxy_missing'] as const;
export type RcAlertKind = (typeof RC_ALERT_KINDS)[number];

// ---------------------------------------------------------------- cost, margin, caps

/** USD minor per seat per month, by SKU (OT_RC_COST_TABLE_JSON). */
export type RcCostTable = Readonly<Record<string, number>>;

/**
 * The quote's USD equivalent: the list total when the list currency is USD, else the charged amount
 * converted back with the table's USD→charge rate (no buffer, rounded up). Null when not derivable.
 */
export function quoteUsdEquivalentMinor(
  quote: Pick<
    Quote,
    'listCurrency' | 'listUnitPriceMinor' | 'billableUnits' | 'amountMinor' | 'currency' | 'fx'
  >,
): number | null {
  if (quote.listCurrency === 'USD') return quote.listUnitPriceMinor * quote.billableUnits;
  if (quote.currency === 'USD') return quote.amountMinor;
  if (quote.fx && quote.fx.from === 'USD' && quote.fx.to === quote.currency) {
    return toSafeNumber(ceilDiv(BigInt(quote.amountMinor) * 1_000_000n, BigInt(quote.fx.rateMicros)));
  }
  return null;
}

/** Wholesale cost of the order: cost table entry × seats × months, else the quote's USD equivalent. */
export function wholesaleCost(
  table: RcCostTable,
  o: { sku: string; quantity: number; termMonths: number | null },
  quoteUsdMinor: number | null,
): { costUsdMinor: number; costSource: CostSource } | null {
  const perSeatMonth = Object.hasOwn(table, o.sku) ? table[o.sku] : undefined;
  if (perSeatMonth !== undefined) {
    return { costUsdMinor: perSeatMonth * o.quantity * (o.termMonths ?? 1), costSource: 'cost_table' };
  }
  return quoteUsdMinor === null ? null : { costUsdMinor: quoteUsdMinor, costSource: 'fallback_quote' };
}

/** required = cost × (1 + marginPct / 100), rounded up to the cent. marginPct may have 2 decimals. */
export function requiredWithMargin(costUsdMinor: number, marginPct: number): number {
  const bps = BigInt(Math.round(marginPct * 100));
  return toSafeNumber(ceilDiv(BigInt(costUsdMinor) * (BPS_SCALE + bps), BPS_SCALE));
}

/** Low-balance threshold default: 2 × the 12-month cost of one `ws-standard` seat, else 100 USD. */
export function defaultLowBalanceUsdMinor(table: RcCostTable): number {
  const std = Object.hasOwn(table, 'ws-standard') ? table['ws-standard'] : undefined;
  return std !== undefined ? 2 * 12 * std : 100_00;
}

export type CapDecision =
  { ok: true } | { ok: false; reason: 'rc_order_usd_cap_exceeded' | 'rc_day_usd_cap_exceeded' };

export function checkUsdCaps(
  requiredUsdMinor: number,
  usedTodayUsdMinor: number,
  caps: { maxOrderUsdMinor: number; maxDayUsdMinor: number },
): CapDecision {
  if (requiredUsdMinor > caps.maxOrderUsdMinor) return { ok: false, reason: 'rc_order_usd_cap_exceeded' };
  if (usedTodayUsdMinor + requiredUsdMinor > caps.maxDayUsdMinor)
    return { ok: false, reason: 'rc_day_usd_cap_exceeded' };
  return { ok: true };
}

/** `12.50`-style decimal string for USD minor units (webhook payloads, e-mails). */
export const usd = (minor: number): string => minorToDecimalString(minor);

/** A USD amount from configuration (e.g. `150`, `12.5`, at most 2 decimals) in minor units. */
export function usdToMinor(value: number): number {
  return toSafeNumber(BigInt(Math.round(value * 100)));
}

// ---------------------------------------------------------------- finance webhook (signed)

export const FINANCE_WEBHOOK_EVENTS = [
  'rc.order.awaiting_balance',
  'rc.order.sla_breached',
  'rc.balance.low',
  'rc.release.completed',
  /** Production RC calls refused: OT_RC_PROXY_URL not configured (no direct call is ever made). */
  'rc.proxy.missing',
] as const;
export type FinanceWebhookEvent = (typeof FINANCE_WEBHOOK_EVENTS)[number];

export interface FinanceWebhookPayload {
  event: FinanceWebhookEvent;
  delivery_id: string;
  /** ISO 8601 UTC. */
  occurred_at: string;
  order: {
    ref: string;
    sku: string;
    quantity: number;
    term_months: number | null;
    required_usd: string;
    cost_source: CostSource;
    paid_at: string | null;
    sla_due_at: string | null;
  } | null;
  balance: {
    rc_balance_usd: string | null;
    reserved_usd: string;
    available_usd: string | null;
    shortfall_usd: string | null;
    low_threshold_usd: string;
  };
  /** Razón social of the customer (billing legal name) or null. No other customer data. */
  billing_name: string | null;
}

export const FINANCE_SIGNATURE_HEADER = 'x-ot-signature';
export const FINANCE_EVENT_HEADER = 'x-ot-event';
export const FINANCE_DELIVERY_HEADER = 'x-ot-delivery';

/** Hex HMAC-SHA256 of `"<t>.<rawBody>"`. */
export function signFinanceWebhook(secret: string, t: number, rawBody: string): string {
  return createHmac('sha256', secret).update(`${t}.${rawBody}`, 'utf8').digest('hex');
}

/** `t=<unix>,v1=<hex>` header value. */
export function financeSignatureHeader(secret: string, t: number, rawBody: string): string {
  return `t=${t},v1=${signFinanceWebhook(secret, t, rawBody)}`;
}

/** Receiver-side check (reference implementation, also used in tests and the docs). */
export function verifyFinanceSignature(
  secret: string,
  header: string,
  rawBody: string,
  nowUnix: number,
  toleranceSeconds = 300,
): boolean {
  const m = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(header.trim());
  if (!m) return false;
  const t = Number(m[1]);
  if (Math.abs(nowUnix - t) > toleranceSeconds) return false;
  const expected = Buffer.from(signFinanceWebhook(secret, t, rawBody), 'hex');
  const got = Buffer.from(m[2] as string, 'hex');
  return expected.length === got.length && timingSafeEqual(expected, got);
}
