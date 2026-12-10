import { DomainError } from '../errors.js';

/**
 * Order lifecycle. Only application code (never an MCP tool argument) drives transitions, and every
 * transition is validated against this table. Illegal transitions throw.
 *
 *   draft → quoted → charge_issued → paid → data_confirmed → provisioning → active
 *                                                                        ↘ failed
 *   any non-terminal state may move to awaiting_human (caps, mismatches, escalations).
 *
 *   Wholesaler balance gate (docs/reseller-provider-balance.md, only with OT_RC_ENABLED=true):
 *   paid | data_confirmed → awaiting_balance → provisioning (release) | awaiting_human | cancelled
 */
export const ORDER_STATES = [
  'draft',
  'quoted',
  'charge_issued',
  'paid',
  'data_confirmed',
  'provisioning',
  'active',
  'failed',
  'awaiting_human',
  /** Paid, waiting for the wholesaler (reseller provider) balance to cover the activation. */
  'awaiting_balance',
  'expired',
  'cancelled',
] as const;

export type OrderState = (typeof ORDER_STATES)[number];

const TRANSITIONS: Record<OrderState, readonly OrderState[]> = {
  draft: ['quoted', 'awaiting_human', 'cancelled'],
  quoted: ['charge_issued', 'expired', 'cancelled', 'awaiting_human'],
  // `paid` is reachable ONLY through PaymentEventService after a verified provider webhook.
  charge_issued: ['paid', 'expired', 'cancelled', 'awaiting_human'],
  paid: ['data_confirmed', 'awaiting_balance', 'awaiting_human'],
  data_confirmed: ['provisioning', 'awaiting_balance', 'awaiting_human'],
  // Released (finance top-up + release run, or board decision); never reachable from an MCP tool.
  // `cancelled` is a board decision (refund handled manually by humans).
  awaiting_balance: ['provisioning', 'awaiting_human', 'cancelled'],
  provisioning: ['active', 'failed', 'awaiting_human'],
  active: [],
  failed: ['awaiting_human'],
  // Board decisions (CLI, board credential) resume a held order.
  awaiting_human: ['quoted', 'cancelled'],
  // A verified late payment (`charge.paid` with late=true) on an expired order is still recorded as
  // paid, then immediately held for human review (never auto-provisioned).
  expired: ['paid', 'awaiting_human'],
  cancelled: [],
};

export const TERMINAL_STATES: readonly OrderState[] = ['active', 'cancelled'];

/**
 * States in which the business has verifiably received money for the order. `failed` is included:
 * it is reachable only via paid → data_confirmed → provisioning → failed; `awaiting_balance` only via
 * paid / data_confirmed. Orders in `awaiting_human`
 * may or may not be paid — use `isOrderPaid` (application/orders.ts), which also checks the charge.
 */
export const PAID_OR_LATER: readonly OrderState[] = [
  'paid',
  'data_confirmed',
  'provisioning',
  'active',
  'failed',
  'awaiting_balance',
];

export function canTransition(from: OrderState, to: OrderState): boolean {
  return TRANSITIONS[from].includes(to);
}

export function assertTransition(from: OrderState, to: OrderState): void {
  if (!canTransition(from, to)) {
    throw new DomainError('illegal_transition', `Illegal order transition ${from} → ${to}`, { from, to });
  }
}

export function allowedTransitions(from: OrderState): readonly OrderState[] {
  return TRANSITIONS[from];
}
