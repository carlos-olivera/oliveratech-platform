import { DomainError } from '../domain/errors.js';
import type { Order } from '../domain/model.js';
import type { ProvisioningOutcome } from '../domain/products/plugin.js';
import { analyticsOf, type AppContext, createBoardTask } from './context.js';
import { loadOrder, transitionOrder } from './orders.js';
import type { RcBalanceService } from './rc-balance-service.js';

/** `awaiting_balance`: paid, waiting for the wholesaler balance — data can still be confirmed meanwhile. */
const CONFIRMABLE_STATES: readonly Order['state'][] = ['quoted', 'charge_issued', 'paid', 'awaiting_balance'];

/**
 * Double confirmation of provisioning data and code-driven provisioning. Provisioning runs only
 * after `paid` (verified webhook) AND confirmed data; failures escalate and are never auto-retried.
 */
export class FulfillmentService {
  constructor(
    private readonly ctx: AppContext,
    /** Post-commit hook when an order became active (customer account: subscription → active). */
    private readonly onActive: ((orderId: string) => Promise<void>) | null = null,
    /** Wholesaler balance gate (OT_RC_ENABLED=true); null keeps the ungated behaviour. */
    private readonly rc: RcBalanceService | null = null,
  ) {}

  private gateFor(order: Order): RcBalanceService | null {
    return this.rc?.appliesTo(order.productType) ? this.rc : null;
  }

  /**
   * Records the customer's double confirmation: the values as first stated and the values the
   * customer confirmed when read back must match exactly (after normalization), satisfy the
   * product schema and match the facts used for eligibility.
   */
  async confirmProvisioningData(input: {
    orderId: string;
    values: Record<string, string>;
    readBackValues: Record<string, string>;
    threadId: string | null;
    agentId: string;
  }) {
    const { repos, clock } = this.ctx;
    const order = await loadOrder(repos, input.orderId);
    if (!CONFIRMABLE_STATES.includes(order.state)) {
      throw new DomainError('conflict', `Provisioning data cannot be confirmed in state ${order.state}`);
    }
    const plugin = this.ctx.products.get(order.productType);
    const problems: string[] = [];
    const confirmed: Record<string, string> = {};
    const allowed = new Set(plugin.confirmationFields.map((f) => f.name));
    for (const k of [...Object.keys(input.values), ...Object.keys(input.readBackValues)]) {
      if (!allowed.has(k)) problems.push(`unexpected_field:${k}`);
    }
    for (const field of plugin.confirmationFields) {
      const norm = field.normalize ?? ((v: string) => v.trim());
      const first = input.values[field.name];
      const second = input.readBackValues[field.name];
      if (first === undefined || second === undefined) {
        problems.push(`missing:${field.name}`);
        continue;
      }
      if (norm(first) !== norm(second)) {
        problems.push(`readback_mismatch:${field.name}`);
        continue;
      }
      const parsed = field.schema.safeParse(norm(first));
      if (!parsed.success) {
        problems.push(`invalid:${field.name}`);
        continue;
      }
      if (field.mustMatchFact) {
        const fact = order.facts[field.mustMatchFact];
        if (typeof fact !== 'string' || norm(fact) !== parsed.data)
          problems.push(`fact_mismatch:${field.name}`);
      }
      confirmed[field.name] = parsed.data;
    }
    if (problems.length === 0 && plugin.validateConfirmation) {
      problems.push(...plugin.validateConfirmation(confirmed, order.facts));
    }
    if (problems.length > 0) {
      throw new DomainError('confirmation_mismatch', 'Provisioning data not confirmed', { problems });
    }
    await repos.orders.setConfirmation(
      order.id,
      { values: confirmed, confirmedAt: clock.now(), recordedBy: input.agentId, threadId: input.threadId },
      clock.now(),
    );
    const after = await this.advance(order.id);
    return { orderId: order.id, confirmedFields: Object.keys(confirmed), state: after.state };
  }

  /** Moves a paid order forward when its preconditions hold. Idempotent; safe to call repeatedly. */
  async advance(orderId: string): Promise<Order> {
    const { repos, clock } = this.ctx;
    let order = await loadOrder(repos, orderId);
    const gate = this.gateFor(order);
    // Sold with the pending-balance notice: paid → awaiting_balance (released later by finance).
    if (gate && order.state === 'paid') order = await gate.onPaidState(order);
    if (order.state === 'paid' && order.confirmation) {
      order = await this.ctx.tx.run((tx) => transitionOrder(tx, order, 'data_confirmed', clock.now()));
    }
    if (order.state !== 'data_confirmed') return order;

    let balanceBefore: number | null = null;
    if (gate) {
      // Live balance re-check, reservation and the per-order double-buy guard, under the balance lock.
      const claim = await gate.claimActivation(order);
      if (claim.kind !== 'claimed') return claim.order;
      order = claim.order;
      balanceBefore = claim.balanceBeforeUsdMinor;
    } else {
      // Claim provisioning with a guarded transition so it can only start once.
      order = await this.ctx.tx.run((tx) => transitionOrder(tx, order, 'provisioning', clock.now()));
    }
    return this.provisionClaimed(order, balanceBefore);
  }

  /**
   * Runs the provisioner for an order already claimed (state `provisioning`) and records the outcome.
   * Also used by the wholesaler release run (awaiting_balance → provisioning).
   */
  async provisionClaimed(order: Order, balanceBeforeUsdMinor: number | null = null): Promise<Order> {
    const { clock } = this.ctx;
    const gate = this.gateFor(order);
    const plugin = this.ctx.products.get(order.productType);
    let outcome: ProvisioningOutcome;
    try {
      outcome = await plugin.provisioner.provision({
        order,
        confirmed: order.confirmation?.values ?? {},
        idempotencyKey: `prov-${order.id}`,
      });
    } catch (e) {
      this.ctx.logger.error('provisioner threw', { orderId: order.id, err: e });
      outcome = { status: 'failed' as const, reason: 'provisioner_exception' };
    }
    const now = clock.now();
    const final = await this.ctx.tx.run(async (tx) => {
      if (gate) await gate.onProvisionedIn(tx, order, outcome, balanceBeforeUsdMinor);
      if (outcome.status === 'succeeded') {
        await tx.orders.setProvisioningResult(
          order.id,
          { status: 'succeeded', externalRef: outcome.externalRef, reason: null, at: now },
          now,
        );
        await tx.leads.update(order.leadId, { stage: 'won', lastActivityAt: now });
        return transitionOrder(tx, order, 'active', now);
      }
      await tx.orders.setProvisioningResult(
        order.id,
        { status: 'failed', externalRef: null, reason: outcome.reason, at: now },
        now,
      );
      const failed = await transitionOrder(tx, order, 'failed', now);
      await createBoardTask(tx, this.ctx, {
        kind: 'provisioning_failure',
        reason: outcome.reason,
        orderId: order.id,
        leadId: order.leadId,
        createdBy: 'system:fulfillment',
      });
      return failed;
    });
    if (gate) await gate.afterProvisioned(final, balanceBeforeUsdMinor);
    analyticsOf(this.ctx).emit(final.state === 'active' ? 'order_active' : 'order_failed', final.leadId, {
      product_type: final.productType,
    });
    if (final.state === 'active' && this.onActive) {
      try {
        await this.onActive(final.id);
      } catch (err) {
        this.ctx.logger.error('post-activation account update failed; the sweep will retry', {
          orderId: final.id,
          err,
        });
      }
    }
    return final;
  }
}
