import { randomUUID } from 'node:crypto';
import type { DiscountCode, DiscountCodeEvent } from '../domain/discount-code.js';
import type { Order, Quote } from '../domain/model.js';
import type { OrderState } from '../domain/order/state-machine.js';
import type { Repos } from '../ports/repositories.js';
import { type AppContext, createBoardTask } from './context.js';

/**
 * Discount-code steps that run INSIDE another transaction (order transitions, the verified payment, the sweep). Kept
 * apart from DiscountCodeService so `transitionOrder` (orders.ts) can call them without an import cycle.
 */

/** Hold reasons after a charge failure: the order cannot be paid with its QR, the code goes back to active. */
export function isChargeFailureHold(reason: string | null): boolean {
  return (
    reason !== null &&
    (reason === 'charge_failed' ||
      reason === 'provider_amount_mismatch' ||
      reason.startsWith('provider_error:') ||
      reason.startsWith('provider_charge_status:'))
  );
}

/** Order transitions that end the purchase the code was reserved for. */
export function releasesDiscount(to: OrderState, holdReason: string | null): boolean {
  return (
    to === 'expired' || to === 'cancelled' || (to === 'awaiting_human' && isChargeFailureHold(holdReason))
  );
}

const eventId = () => `dce_${randomUUID()}`;

export async function appendDiscountEvent(
  repos: Repos,
  e: Omit<DiscountCodeEvent, 'id' | 'conversationKeyHash' | 'leadId' | 'orderId'> &
    Partial<Pick<DiscountCodeEvent, 'conversationKeyHash' | 'leadId' | 'orderId'>>,
) {
  await repos.discountCodes.appendEvent({
    id: eventId(),
    orderId: null,
    leadId: null,
    conversationKeyHash: null,
    ...e,
    reason: e.reason?.slice(0, 120) ?? null,
  });
}

/**
 * Releases the code reserved for `orderId` (if any) inside the caller's transaction: back to active, and the quote
 * gets its price-table amount back while it has no charge (a charged quote keeps what was charged, so a late payment
 * still matches). Idempotent. Called by `transitionOrder` on expired / cancelled / charge-failure holds.
 */
export async function releaseDiscountForOrderInTx(
  tx: Repos,
  orderId: string,
  reason: string,
  at: Date,
  actor = 'system:discount-codes',
): Promise<boolean> {
  const code = await tx.discountCodes.getReservedForOrder(orderId);
  if (!code) return false;
  return releaseCodeInTx(tx, code, reason, at, actor);
}

export async function releaseCodeInTx(
  tx: Repos,
  code: DiscountCode,
  reason: string,
  at: Date,
  actor: string,
) {
  const orderId = code.reservedOrderId;
  const quoteId = code.reservedQuoteId;
  if (!orderId || !(await tx.discountCodes.release(code.id, orderId, at))) return false;
  if (quoteId) await tx.quotes.removeDiscount(quoteId, code.id);
  await appendDiscountEvent(tx, { codeId: code.id, kind: 'released', orderId, reason, actor, at });
  return true;
}

/**
 * Inside the verified payment transaction (PaymentEventService.onPaid, normal payment only): the code of the paid
 * quote becomes `used` by the order. Released meanwhile but still active → re-claimed. Taken by another order or
 * disabled → `use_conflict` audit + a payment_review task; the payment and its amount stand (never blocks the
 * pipeline).
 */
export async function markDiscountUsedInTx(
  tx: Repos,
  ctx: Pick<AppContext, 'ids' | 'clock' | 'logger'>,
  o: { order: Order; quote: Quote | null; at: Date; eventId?: string },
): Promise<'none' | 'used' | 'already_used' | 'conflict'> {
  const codeId = o.quote?.discountCodeId;
  if (!o.quote || !codeId) return 'none';
  const before = await tx.discountCodes.get(codeId);
  if (!before) return 'none';
  if (before.status === 'used' && before.usedOrderId === o.order.id) return 'already_used';
  if (await tx.discountCodes.markUsed(codeId, o.order.id, o.at)) {
    await appendDiscountEvent(tx, {
      codeId,
      kind: 'used',
      orderId: o.order.id,
      leadId: o.order.leadId,
      reason: before.status === 'active' ? 'reclaimed_after_release' : 'payment_confirmed',
      actor: 'system:payment-events',
      at: o.at,
    });
    return 'used';
  }
  await appendDiscountEvent(tx, {
    codeId,
    kind: 'use_conflict',
    orderId: o.order.id,
    leadId: o.order.leadId,
    reason: `code_${before.status}`,
    actor: 'system:payment-events',
    at: o.at,
  });
  await createBoardTask(tx, ctx, {
    kind: 'payment_review',
    reason: 'discount_code_conflict_on_payment',
    orderId: o.order.id,
    leadId: o.order.leadId,
    refs: { quoteId: o.quote.id, discountCodeId: codeId, ...(o.eventId ? { eventId: o.eventId } : {}) },
    createdBy: 'system:payment-events',
  });
  ctx.logger.warn('discount code taken before payment; charged amount kept', {
    orderId: o.order.id,
    discountCodeId: codeId,
    status: before.status,
  });
  return 'conflict';
}
