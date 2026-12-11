import { createHmac, timingSafeEqual } from 'node:crypto';
import { BPS_SCALE, ceilDiv, minorToDecimalString, toSafeNumber } from './money.js';
import type { Quote } from './model.js';

/**
 * Reseller provider wholesaler balance gate: pure rules (no I/O). Every provider-side amount (balance,
 * reservations, ledger, cost, required, caps once converted, thresholds) is an integer number of minor
 * units of the reseller provider ACCOUNT CURRENCY (`OT_RC_ACCOUNT_CURRENCY`, default BOB — the currency the
 * wallet is actually held in, whatever code the balance API labels it with: OT_RC_REPORTED_CURRENCY_LABEL).
 * Caps are business policy defined in USD and converted with the USD→account FX rate at each check. FX rates are fixed-point integers scaled by 1e6 ("micros"). Nothing here
 * moves money.
 */

// ---------------------------------------------------------------- entities

/** How an order of the gated product will be fulfilled, decided by code at quote time. */
export type FulfillmentMode = 'reserved' | 'pending_balance';
/** `cost_table`: OT_RC_COST_TABLE_JSON; `fallback_quote`: the quote amount in the account currency. */
export type CostSource = 'cost_table' | 'fallback_quote';
/** Which ETA the customer was shown with a pending_balance notice. */
export type ActivationEta = 'within_business_hours' | 'next_business_day';

/**
 * One row per gated order (`rc_order_gates`). Amounts in `currency` (the reseller provider account currency)
 * minor units.
 */
export interface RcOrderGate {
  orderId: string;
  mode: FulfillmentMode;
  /** ISO 4217 code of `costMinor` / `requiredMinor` (the account currency when the gate was created). */
  currency: string;
  costMinor: number;
  /** cost × (1 + margin); the figure compared with the available balance and the caps. */
  requiredMinor: number;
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

/**
 * Part of the reseller provider balance held for an order between quote and activation (`rc_reservations`).
 */
export interface RcReservation {
  id: string;
  orderId: string;
  /** Account-currency minor units (the gate's `requiredMinor`). */
  amountMinor: number;
  status: ReservationStatus;
  /** null = pinned (order paid): it no longer expires and is consumed or released by activation. */
  expiresAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export const RC_LEDGER_KINDS = [
  'reservation',
  'reservation_release',
  /** Intent row written BEFORE calling the reseller provider; unique per order (double-buy guard). */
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
  /** ISO 4217 code of every amount of the row (as it was at the time; never restated). */
  currency: string;
  amountMinor: number;
  rcOrderId: string | null;
  balanceBeforeMinor: number | null;
  balanceAfterMinor: number | null;
  /** Reason code / source tag only (no PII, no provider payload). */
  detail: string | null;
  createdBy: string;
}

export interface RcLedgerEntry extends RcLedgerEntryInput {
  id: string;
  createdAt: Date;
}

/** Throttled alerts (at most once per interval, persisted): low balance, missing proxy, stale FX rate. */
export const RC_ALERT_KINDS = ['balance_low', 'proxy_missing', 'fx_stale', 'autorenew_on'] as const;
export type RcAlertKind = (typeof RC_ALERT_KINDS)[number];

// ---------------------------------------------------------------- money helpers (exact, integer)

/** Fixed-point scale of FX rates (micros). */
export const RATE_SCALE = 1_000_000n;

/** floor(usdMinor × rate): a USD amount (minor) in account-currency minor units. Caps are never rounded up. */
export function usdToAccountMinorFloor(usdMinor: number, rateMicros: bigint): number {
  return toSafeNumber((BigInt(usdMinor) * rateMicros) / RATE_SCALE);
}

/** ceil(usdMinor × rate): conversions of prices/costs (never understated). */
export function usdToAccountMinorCeil(usdMinor: number, rateMicros: bigint): number {
  return toSafeNumber(ceilDiv(BigInt(usdMinor) * rateMicros, RATE_SCALE));
}

/** floor(minor / rate): the USD equivalent of an account-currency amount (display only). */
export function accountToUsdMinorFloor(minor: number, rateMicros: bigint): number {
  const v = BigInt(minor) * RATE_SCALE;
  return toSafeNumber(v >= 0n ? v / rateMicros : -(-v / rateMicros));
}

// ---------------------------------------------------------------- cost, margin, caps

/**
 * Account-currency minor units per seat per month, by SKU (OT_RC_COST_TABLE_JSON, taken from the reseller
 * provider's `reseller-price.json`): one number for every operation, or separate `new` / `renewal` prices,
 * optionally with `monthly` — the cost per seat of a 1-month tenure (the provider's monthly price is higher
 * than 1/12 of the annual one, so it is never derived from the per-month annual figures).
 */
export type RcCostEntry =
  number | { readonly new: number; readonly renewal: number; readonly monthly?: number };
export type RcCostTable = Readonly<Record<string, RcCostEntry>>;
export type RcOperation = 'new' | 'renewal';

/** Per seat-month cost of a cost-table entry for the operation (a plain number applies to both). */
export function costPerSeatMonth(entry: RcCostEntry, operation: RcOperation): number {
  return typeof entry === 'number' ? entry : entry[operation];
}

/** Cost per seat of a 1-month tenure, or null when the entry has none. */
export function monthlyCostPerSeat(entry: RcCostEntry): number | null {
  return typeof entry === 'number' ? null : (entry.monthly ?? null);
}

/**
 * The quote amount in the account currency (fallback cost): the charged amount when charged in the
 * account currency, else the list total when listed in it; USD amounts are converted with the effective
 * USD→account rate (rounded up); with a USD account, non-USD quotes are converted back at the price
 * table's rate (no buffer), else — no FX in the quote — at `quoteRateMicros` (USD → quote currency, the
 * stored admin rate), rounded UP so the cost is never understated. Null when not derivable.
 */
export function quoteAccountEquivalentMinor(
  quote: Pick<
    Quote,
    'listCurrency' | 'listUnitPriceMinor' | 'billableUnits' | 'amountMinor' | 'currency' | 'fx'
  >,
  accountCurrency: string,
  usdRateMicros: bigint,
  quoteRateMicros: bigint | null = null,
): number | null {
  const listTotal = quote.listUnitPriceMinor * quote.billableUnits;
  if (quote.currency === accountCurrency) return quote.amountMinor;
  if (quote.listCurrency === accountCurrency) return listTotal;
  if (accountCurrency === 'USD') {
    if (quote.fx && quote.fx.from === 'USD' && quote.fx.to === quote.currency)
      return toSafeNumber(ceilDiv(BigInt(quote.amountMinor) * RATE_SCALE, BigInt(quote.fx.rateMicros)));
    if (quoteRateMicros !== null && quoteRateMicros > 0n)
      return toSafeNumber(ceilDiv(BigInt(quote.amountMinor) * RATE_SCALE, quoteRateMicros));
    return null;
  }
  if (quote.currency === 'USD') return usdToAccountMinorCeil(quote.amountMinor, usdRateMicros);
  if (quote.listCurrency === 'USD') return usdToAccountMinorCeil(listTotal, usdRateMicros);
  return null;
}

/**
 * Wholesale cost of the order: cost-table entry × seats × months, else the quote amount (fallback). A
 * 1-month term uses the entry's `monthly` cost × seats; without it, the quote amount (conservative) — never
 * the annual per-month cost, which understates a 1-month tenure.
 */
export function wholesaleCost(
  table: RcCostTable,
  o: { sku: string; quantity: number; termMonths: number | null; operation: RcOperation },
  fallbackMinor: number | null,
): { costMinor: number; costSource: CostSource } | null {
  const entry = Object.hasOwn(table, o.sku) ? table[o.sku] : undefined;
  const monthly = entry !== undefined && o.termMonths === 1 ? monthlyCostPerSeat(entry) : null;
  if (monthly !== null) return { costMinor: monthly * o.quantity, costSource: 'cost_table' };
  if (entry !== undefined && o.termMonths !== 1) {
    return {
      costMinor: costPerSeatMonth(entry, o.operation) * o.quantity * (o.termMonths ?? 1),
      costSource: 'cost_table',
    };
  }
  return fallbackMinor === null ? null : { costMinor: fallbackMinor, costSource: 'fallback_quote' };
}

/** required = cost × (1 + marginPct / 100), rounded up to the minor unit. marginPct may have 2 decimals. */
export function requiredWithMargin(costMinor: number, marginPct: number): number {
  const bps = BigInt(Math.round(marginPct * 100));
  return toSafeNumber(ceilDiv(BigInt(costMinor) * (BPS_SCALE + bps), BPS_SCALE));
}

/**
 * USD fallback of the derived low-balance threshold (development/tests only: production sets
 * OT_RC_LOW_BALANCE). Fictitious figure, consistent with the example threshold at the example FX rate.
 */
export const LOW_BALANCE_FALLBACK_USD_MINOR = 150_00;

/**
 * Derived low-balance threshold (account currency), used only when no threshold is configured: 2 × the
 * 12-month cost of one `ws-standard` seat (new price) from the cost table, else the account-currency
 * equivalent of LOW_BALANCE_FALLBACK_USD_MINOR at the effective rate.
 */
export function defaultLowBalanceMinor(table: RcCostTable, usdRateMicros: bigint): number {
  const std = Object.hasOwn(table, 'ws-standard') ? table['ws-standard'] : undefined;
  return std !== undefined
    ? 2 * 12 * costPerSeatMonth(std, 'new')
    : usdToAccountMinorFloor(LOW_BALANCE_FALLBACK_USD_MINOR, usdRateMicros);
}

export type CapDecision =
  { ok: true } | { ok: false; reason: 'rc_order_usd_cap_exceeded' | 'rc_day_usd_cap_exceeded' };

/** Caps already converted to the account currency (the USD caps × the effective FX rate, floored). */
export interface AccountCaps {
  maxOrderMinor: number;
  maxDayMinor: number;
}

export function checkCaps(requiredMinor: number, usedTodayMinor: number, caps: AccountCaps): CapDecision {
  if (requiredMinor > caps.maxOrderMinor) return { ok: false, reason: 'rc_order_usd_cap_exceeded' };
  if (usedTodayMinor + requiredMinor > caps.maxDayMinor)
    return { ok: false, reason: 'rc_day_usd_cap_exceeded' };
  return { ok: true };
}

/** `12.50`-style decimal string of minor units (webhook payloads, responses, e-mails). */
export const dec = (minor: number): string => minorToDecimalString(minor);

/** A 2-decimal amount from configuration (e.g. `100`, `12.5`) in minor units, exactly. */
export function amountToMinor(value: number): number {
  return toSafeNumber(BigInt(Math.round(value * 100)));
}

// ---------------------------------------------------------------- finance webhook (signed)

export const FINANCE_WEBHOOK_EVENTS = [
  'rc.order.awaiting_balance',
  'rc.order.sla_breached',
  'rc.balance.low',
  'rc.release.completed',
  /**
   * Production reseller provider calls refused: OT_RC_PROXY_URL not configured (no direct call is ever made).
   */
  'rc.proxy.missing',
  /**
   * The reseller provider reported auto-renew ON for an order we placed with auto-renew=false (anomaly; board
   * task).
   */
  'rc.order.autorenew_on',
  /** USD caps changed through the admin endpoint / CLI. */
  'rc.limits.changed',
  /** A temporary raise expired: the previous permanent caps apply again. */
  'rc.limits.reverted',
  /** The stored USD→account FX rate changed. */
  'rc.fx_rate.changed',
  /** The stored FX rate is older than 72 h (it still applies; sales continue). */
  'rc.fx_rate.stale',
] as const;
export type FinanceWebhookEvent = (typeof FINANCE_WEBHOOK_EVENTS)[number];

/** `limits` object of `rc.limits.changed` / `rc.limits.reverted` (USD caps; caps converted in `currency`). */
export interface FinanceWebhookLimits {
  kind: 'limits' | 'limits_revert_expired';
  old: { max_order_usd: string; max_day_usd: string; effective_until: string | null };
  new: { max_order_usd: string; max_day_usd: string; effective_until: string | null };
  /** Effective caps in the account currency at `fx_rate`. */
  order_cap: string;
  day_cap: string;
  fx_rate: string;
  requested_by: string;
  reason: string;
  request_id: string;
  actor: string;
}

/** `fx` object of `rc.fx_rate.changed` / `rc.fx_rate.stale`. */
export interface FinanceWebhookFx {
  pair: string;
  old_rate: string | null;
  rate: string;
  /** Signed percentage, 2 decimals (`changed` only). */
  change_pct: string | null;
  source_url: string | null;
  rate_date: string | null;
  updated_at: string | null;
  age_hours: number | null;
  forced: boolean;
  requested_by: string | null;
  reason: string | null;
  request_id: string | null;
  actor: string | null;
}

export interface FinanceWebhookPayload {
  event: FinanceWebhookEvent;
  delivery_id: string;
  /** ISO 8601 UTC. */
  occurred_at: string;
  /** Currency of every amount in `order` and `balance` (the reseller provider account currency, e.g. USD). */
  currency: string;
  order: {
    ref: string;
    sku: string;
    quantity: number;
    term_months: number | null;
    required: string;
    cost_source: CostSource;
    paid_at: string | null;
    sla_due_at: string | null;
  } | null;
  balance: {
    rc_balance: string | null;
    reserved: string | null;
    available: string | null;
    shortfall: string | null;
    low_threshold: string;
  };
  /** Razón social of the customer (billing legal name) or null. No other customer data. */
  billing_name: string | null;
  /** Only on `rc.limits.*`. */
  limits?: FinanceWebhookLimits;
  /** Only on `rc.fx_rate.*`. */
  fx?: FinanceWebhookFx;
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
