import type { FinanceWebhookEvent, FinanceWebhookPayload } from '../domain/rc-balance.js';

/**
 * Wholesaler (reseller provider) port: balance read and Workspace order placement. Adapters live in
 * src/adapters/reseller-provider (fake for tests/dev, HTTP for production). Funding the balance (top-ups) is
 * deliberately absent: money only ever moves through humans.
 */

/**
 * Production requires the forward proxy (fixed egress IP): without OT_RC_PROXY_URL no request is sent and
 * calls fail with this reason (RcUnavailableError for reads, `{ ok: false }` for orders).
 */
export const RC_PROXY_NOT_CONFIGURED = 'rc_proxy_not_configured';

/** Balance unreadable (network, timeout, HTTP error, unexpected body): callers fail closed. */
export class RcUnavailableError extends Error {
  constructor(readonly reason: string) {
    super(`Reseller provider unavailable: ${reason}`);
    this.name = 'RcUnavailableError';
  }
}

export interface RcWorkspaceOrderRequest {
  /**
   * Our order id: idempotency key on our side (the reseller provider has no idempotency key; the DB guard
   * prevents re-buys).
   */
  orderId: string;
  domain: string;
  seats: number;
  months: number;
  planId: string;
  customerId: string;
}

export type RcOrderResult =
  /**
   * `debitMinor`: what the reseller provider reported debiting, in the account currency (minor units), when
   * it reports it.
   */
  /**
   * `autoRenew`: the auto-renew state the reseller provider reported for the new order, when it reports one.
   * We always send `auto-renew=false`; `true` here is an anomaly (the reseller provider would draw on the
   * wallet before expiry).
   */
  | { ok: true; rcOrderId: string; debitMinor?: number; autoRenew?: boolean }
  /**
   * `rc_unavailable`: no answer (timeout, 5xx, unparseable) — the order MAY have been placed; humans check
   * the reseller provider before any retry. Anything else: the reseller provider refused the order.
   */
  | { ok: false; reason: string };

/** Balance read: available = balance − locked (≥ 0), in `currency` minor units (floored). */
export interface RcBalance {
  availableMinor: number;
  /**
   * ISO 4217 code the reseller provider reports (`sellingcurrencysymbol`); compared with
   * OT_RC_ACCOUNT_CURRENCY by callers.
   */
  currency: string;
}

export interface ResellerProviderClient {
  /** Throws RcUnavailableError when it cannot be read. */
  getBalance(): Promise<RcBalance>;
  addWorkspaceOrder(req: RcWorkspaceOrderRequest): Promise<RcOrderResult>;
}

/** Signed JSON notifications to the finance agent (OT_GROKBOT_FINANCE_WEBHOOK_URL). */
export interface FinanceWebhookSender {
  send(
    event: FinanceWebhookEvent,
    payload: FinanceWebhookPayload,
  ): Promise<{ ok: boolean; deliveryId: string; status: string }>;
}

/** Outcome of the WhatsApp licence-active notice (reason codes only, never contact data). */
export interface LicenseActiveWhatsAppOutcome {
  /** sent; draft = waiting for board approval (send policy); blocked = never band; skipped; failed. */
  status: 'sent' | 'draft' | 'blocked' | 'skipped' | 'failed';
  reason: string | null;
}

/**
 * WhatsApp "licence active" notice once an order is `active` (instant activation or finance release), called
 * by the order-notice worker at most once per order. The real implementation
 * (`WhatsAppLicenseActiveHook`, application layer) sends the approved utility template
 * `LICENSE_ACTIVE_WA_TEMPLATE` through the send policy and the WhatsApp outbox; it is a no-op (`skipped`)
 * while the template is unset or not APPROVED at Meta.
 */
export interface LicenseActiveWhatsAppHook {
  notifyLicenseActive(orderId: string): Promise<LicenseActiveWhatsAppOutcome>;
}
