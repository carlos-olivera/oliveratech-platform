import { DomainError, notFound } from '../domain/errors.js';
import type { Order } from '../domain/model.js';
import { assertTransition, PAID_OR_LATER, type OrderState } from '../domain/order/state-machine.js';
import type { Repos } from '../ports/repositories.js';

/**
 * The single code path that changes order state. It validates the transition against the state
 * machine and applies it with an optimistic guard on the current state. Never exposed as a tool.
 */
export async function transitionOrder(
  repos: Repos,
  order: Order,
  to: OrderState,
  at: Date,
  holdReason: string | null = null,
): Promise<Order> {
  assertTransition(order.state, to);
  const ok = await repos.orders.transition(
    order.id,
    order.state,
    to,
    at,
    to === 'awaiting_human' ? holdReason : null,
  );
  if (!ok) {
    throw new DomainError(
      'conflict',
      `Order ${order.id} changed concurrently; expected state ${order.state}`,
    );
  }
  return { ...order, state: to, holdReason: to === 'awaiting_human' ? holdReason : null, updatedAt: at };
}

/**
 * Whether code has verified a payment for the order: a paid-or-later state, or a charge marked
 * `paid` (only ever set by a verified `charge.paid` webhook) — covers orders held for review after
 * payment (`awaiting_human`).
 */
export async function isOrderPaid(repos: Repos, order: Order): Promise<boolean> {
  if (PAID_OR_LATER.includes(order.state)) return true;
  if (!order.currentQuoteId) return false;
  return (await repos.charges.getByQuote(order.currentQuoteId))?.status === 'paid';
}

export async function loadOrder(repos: Repos, id: string): Promise<Order> {
  const o = await repos.orders.get(id);
  if (!o) throw notFound('Order', id);
  return o;
}
