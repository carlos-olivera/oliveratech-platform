import type { FinanceWebhookEvent, FinanceWebhookPayload } from '../domain/rc-balance.js';

/**
 * Wholesaler (reseller provider, "RC") port: balance read and Workspace order placement. Adapters live in
 * src/adapters/reseller provider (fake for tests/dev, HTTP for production). Funding the balance (top-ups) is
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
    super(`reseller provider unavailable: ${reason}`);
    this.name = 'RcUnavailableError';
  }
}

export interface RcWorkspaceOrderRequest {
  /** Our order id: idempotency key on our side (RC has no idempotency key; the DB guard prevents re-buys). */
  orderId: string;
  domain: string;
  seats: number;
  months: number;
  planId: string;
  customerId: string;
}

export type RcOrderResult =
  /** `debitMinor`: what RC reported debiting, in the account currency (minor units), when it reports it. */
  /**
   * `autoRenew`: the auto-renew state RC reported for the new order, when it reports one. We always send
   * `auto-renew=false`; `true` here is an anomaly (RC would draw on the wallet before expiry).
   */
  | { ok: true; rcOrderId: string; debitMinor?: number; autoRenew?: boolean }
  /**
   * `rc_unavailable`: no answer (timeout, 5xx, unparseable) — the order MAY have been placed; humans check
   * RC before any retry. Anything else: RC refused the order.
   */
  | { ok: false; reason: string };

/** Balance read: available = balance − locked (≥ 0), in `currency` minor units (floored). */
export interface RcBalance {
  availableMinor: number;
  /** ISO 4217 code RC reports (`sellingcurrencysymbol`); compared with OT_RC_ACCOUNT_CURRENCY by callers. */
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

/**
 * Tax-invoice hook, called once per verified payment (after commit, never blocking). The default adapter
 * does nothing; the invoicing integration provides the real implementation (docs/reseller-provider-balance.md).
 */
export interface InvoiceEnqueuer {
  enqueueInvoice(orderId: string): Promise<void>;
}

/**
 * WhatsApp "licence active" notice after a held activation is released. Outside the 24 h service window it
 * needs an approved Meta utility template, which does not exist yet: the default adapter is a no-op.
 */
export interface LicenseActiveWhatsAppHook {
  notifyLicenseActive(orderId: string): Promise<void>;
}
