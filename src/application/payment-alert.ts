import type { Charge, Order, Quote } from '../domain/model.js';
import { formatMoney } from '../domain/money.js';
import { documentTypeName } from '../domain/invoicing.js';
import type { PaymentAlertPayload } from '../ports/payment-alert.js';
import { accountsOf, type AppContext } from './context.js';

/** Where `issue_charge` was reached from: an agent (MCP tool) or the customer portal. */
export type ChargeOrigin = 'agent' | 'portal';

export interface ChargeIssuedAlertInput {
  order: Order;
  quote: Quote;
  charge: Charge;
  origin: ChargeOrigin;
}

/** Builds the owner alert from committed data (reads only; null where a value is unknown). */
export async function buildChargeIssuedAlert(
  ctx: AppContext,
  input: ChargeIssuedAlertInput,
  test: boolean,
): Promise<PaymentAlertPayload> {
  const { repos } = ctx;
  const { order, quote, charge } = input;
  const [lead, contact, billing] = await Promise.all([
    repos.leads.get(order.leadId),
    repos.orderContacts.get(order.id),
    repos.billingIdentities.get(order.id),
  ]);
  const live = lead && !lead.erasedAt ? lead : null;
  const handle = live?.contactHandle ?? null;
  let plan: string | null;
  try {
    plan = ctx.products.sku(order.productType, order.sku).title;
  } catch {
    plan = null;
  }
  const accounts = accountsOf(ctx);
  return {
    event: 'charge_issued',
    occurred_at: ctx.clock.now().toISOString(),
    order_id: order.id,
    charge_id: charge.id,
    quote_id: quote.id,
    channel: input.origin === 'portal' ? 'portal' : (lead?.contactChannel ?? null),
    customer: {
      name: live?.displayName ?? null,
      email: contact?.email ?? (live?.contactChannel === 'email' ? handle : null),
      phone: contact?.phone ?? (live?.contactChannel === 'whatsapp' ? handle : null),
    },
    billing: {
      invoice_requested: billing?.invoiceRequested ?? null,
      legal_name: billing?.legalName ?? null,
      document_type: billing?.documentType ? documentTypeName(billing.documentType) : null,
      document_number: billing?.documentNumber ?? null,
      complement: billing?.complement ?? null,
    },
    domain: typeof order.facts.domain === 'string' ? order.facts.domain : null,
    product: { product_type: order.productType, sku: order.sku, plan, operation: order.operation },
    users: quote.quantity,
    term_months: quote.termMonths,
    amount: charge.amountMinor / 100,
    amount_minor: charge.amountMinor,
    amount_display: formatMoney({ amountMinor: charge.amountMinor, currency: charge.currency }),
    currency: charge.currency,
    qr_expires_at: charge.expiresAt?.toISOString() ?? null,
    portal_url: accounts.portalEnabled ? `${accounts.portalOrigin}/cuenta/cotizacion/${quote.id}` : null,
    test,
  };
}

/**
 * Fire-and-forget owner alert after a new QR was committed. No-op (no reads, no network) when the webhook is
 * not configured. Never throws and never rejects: callers do not await it. Logs ids only.
 */
export function notifyChargeIssued(ctx: AppContext, input: ChargeIssuedAlertInput): Promise<void> {
  const alert = ctx.paymentAlert;
  if (!alert) return Promise.resolve();
  const ids = { orderId: input.order.id, chargeId: input.charge.id };
  return (async () => {
    try {
      await alert.sender.send(await buildChargeIssuedAlert(ctx, input, alert.test));
    } catch (err) {
      ctx.logger.warn('payment alert failed', {
        ...ids,
        errorName: err instanceof Error ? err.name : 'unknown',
      });
    }
  })().catch(() => undefined);
}
