import { DomainError } from '../domain/errors.js';
import type { Order } from '../domain/model.js';
import { type ProvisioningOutcome, RENEWAL_REQUIRES_MANUAL } from '../domain/products/plugin.js';
import type { Repos } from '../ports/repositories.js';

import { analyticsOf, type AppContext, createBoardTask } from './context.js';
import type { LicenseActiveNotifier } from './license-active-notifier.js';
import { loadOrder, transitionOrder } from './orders.js';
import type { RcBalanceService } from './rc-balance-service.js';
import type { WorkspaceSetupService } from './workspace-setup-service.js';

/** `awaiting_balance`: paid, waiting for the wholesaler balance — data can still be confirmed meanwhile. */
const CONFIRMABLE_STATES: readonly Order['state'][] = ['quoted', 'charge_issued', 'paid', 'awaiting_balance'];
/** Paid states from which a manual renewal is moved to a person (never further toward provisioning). */
const MANUAL_RENEWAL_HOLDABLE: readonly Order['state'][] = ['paid', 'data_confirmed', 'awaiting_balance'];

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
    /** Customer "licence active" notice (durable row in the activation tx, processed post-commit). */
    private readonly notices: LicenseActiveNotifier | null = null,
    /** Workspace admin setup (OT_RC_ADMIN_SETUP_ENABLED): durable row in the activation tx, run post-commit. */
    private readonly setup: WorkspaceSetupService | null = null,
  ) {}

  private gateFor(order: Order): RcBalanceService | null {
    return this.rc?.appliesTo(order.productType) ? this.rc : null;
  }

  /** A renewal of a product whose renewals are completed by a person (workspace): never provisioned by code. */
  requiresManualRenewal(order: Order): boolean {
    return (
      order.operation === 'renewal' &&
      this.ctx.products.get(order.productType).lifecycle.manualRenewal === true
    );
  }

  /**
   * Inside a transaction: a paid manual renewal → `awaiting_human` (`renewal_requires_manual`) with ONE board
   * task (the guarded transition makes it once per order), and any wholesaler reservation/gate of the order
   * released so no balance stays reserved for it. Used in the payment transaction, by `advance` and by the
   * wholesaler release run. The invoice job of the payment is unaffected (written in the payment transaction).
   */
  async holdManualRenewalIn(tx: Repos, order: Order, now: Date): Promise<Order> {
    const held = await transitionOrder(tx, order, 'awaiting_human', now, RENEWAL_REQUIRES_MANUAL);
    await createBoardTask(tx, this.ctx, {
      kind: 'account_review',
      reason: RENEWAL_REQUIRES_MANUAL,
      orderId: order.id,
      leadId: order.leadId,
      refs: order.currentQuoteId ? { quoteId: order.currentQuoteId } : {},
      createdBy: 'system:fulfillment',
    });
    await this.gateFor(order)?.releaseForHoldIn(tx, order.id, RENEWAL_REQUIRES_MANUAL, now);
    this.ctx.logger.info('paid renewal held for a person', {
      orderId: order.id,
      outcome: RENEWAL_REQUIRES_MANUAL,
    });
    return held;
  }

  /** `holdManualRenewalIn` in its own transaction (re-reads the order; under the balance lock when gated). */
  private async holdManualRenewal(order: Order): Promise<Order> {
    const gate = this.gateFor(order);
    const run = () =>
      this.ctx.tx.run(async (tx) => {
        if (gate) await tx.rc.lockState();
        const o = await loadOrder(tx, order.id);
        if (!MANUAL_RENEWAL_HOLDABLE.includes(o.state)) return o;
        return this.holdManualRenewalIn(tx, o, this.ctx.clock.now());
      });
    return gate ? gate.serialize(run) : run();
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
      if (first === undefined && second === undefined && field.optional) continue;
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
    // Renewals never reach the balance claim / provisioning (the add-order call must never renew).
    if (this.requiresManualRenewal(order)) {
      return MANUAL_RENEWAL_HOLDABLE.includes(order.state) ? this.holdManualRenewal(order) : order;
    }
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
      balanceBefore = claim.balanceBeforeMinor;
    } else {
      // Claim provisioning with a guarded transition so it can only start once.
      order = await this.ctx.tx.run((tx) => transitionOrder(tx, order, 'provisioning', clock.now()));
    }
    return this.provisionClaimed(order, balanceBefore);
  }

  /**
   * Crash-safety sweep of the automatic activation: re-runs `advance` (idempotent, guarded transitions; the
   * wholesaler gate re-reads the balance and keeps its unique reseller provider attempt row) for orders left in
   * `data_confirmed`, or `paid` with confirmed data, for longer than `olderThanMs` — e.g. the process died
   * between the payment commit and the post-commit `advance`. Never touches `provisioning` (a reseller provider call may
   * have happened: humans check) nor held orders. Never throws.
   */
  async resumeStalled(opts: { olderThanMs?: number; limit?: number } = {}): Promise<{ resumed: number }> {
    const before = new Date(this.ctx.clock.now().getTime() - (opts.olderThanMs ?? 10 * 60_000));
    let resumed = 0;
    try {
      for (const id of await this.ctx.repos.orders.listStalledForAdvance(before, opts.limit ?? 20)) {
        try {
          const after = await this.advance(id);
          resumed++;
          this.ctx.logger.warn('stalled paid order advanced by the sweep', {
            orderId: id,
            state: after.state,
          });
        } catch (err) {
          this.ctx.logger.error('stalled order advance failed', { orderId: id, err });
        }
      }
    } catch (err) {
      this.ctx.logger.warn('stalled order sweep failed', { err });
    }
    return { resumed };
  }

  /**
   * Runs the provisioner for an order already claimed (state `provisioning`) and records the outcome.
   * Also used by the wholesaler release run (awaiting_balance → provisioning), so both activation paths
   * share the post-activation steps (account update, licence-active notice).
   */
  async provisionClaimed(order: Order, balanceBeforeMinor: number | null = null): Promise<Order> {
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
      if (gate) await gate.onProvisionedIn(tx, order, outcome, balanceBeforeMinor);
      if (outcome.status === 'succeeded') {
        await tx.orders.setProvisioningResult(
          order.id,
          { status: 'succeeded', externalRef: outcome.externalRef, reason: null, at: now },
          now,
        );
        await tx.leads.update(order.leadId, { stage: 'won', lastActivityAt: now });
        const active = await transitionOrder(tx, order, 'active', now);
        // Same transaction: the notice exists iff the activation committed (exactly once per order).
        await this.notices?.enqueueIn(tx, active, now);
        await this.setup?.enqueueIn(tx, active, outcome.externalRef, now);
        return active;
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
    if (gate) await gate.afterProvisioned(final, balanceBeforeMinor, outcome);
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
    // After the account update (it records the confirmed admin e-mail the notice goes to). Never throws.
    if (final.state === 'active' && this.notices) await this.notices.afterActive(final.id);
    // Admin account at the reseller provider, then the account-created notice. Never throws.
    if (final.state === 'active' && this.setup) await this.setup.afterActive(final.id);
    return final;
  }
}
