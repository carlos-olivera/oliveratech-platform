import { activationDelayEmailEs, licenseActiveEmailEs } from '../domain/customer-copy.js';
import type { Order } from '../domain/model.js';
import { dec } from '../domain/rc-balance.js';
import { rateToString } from '../domain/rc-limits.js';
import { boliviaDay, boliviaDayRange } from '../domain/time.js';
import { accountsOf, type AppContext, createBoardTask } from './context.js';
import type { FulfillmentService } from './fulfillment-service.js';
import { loadOrder } from './orders.js';
import { availableOf } from './rc-alerts.js';
import type { RcBalanceService } from './rc-balance-service.js';

const ACTOR = 'system:rc-release';
/** Upper bound of orders examined per run (FIFO). */
const SCAN_LIMIT = 200;

export interface ReleaseResult {
  status: 'ok' | 'rc_unavailable';
  dry_run: boolean;
  /** Currency of every amount below (the reseller provider account currency, e.g. BOB). */
  currency: string;
  /** Refs only (order ids), never customer data. */
  activated: Array<{ ref: string; required: string; rc_order_id: string | null }>;
  /**
   * Claimed but the reseller provider order failed (board task created; humans check the reseller provider
   * before any retry).
   */
  failed: Array<{ ref: string; reason: string }>;
  /** Moved to human review (over the per-order cap, or a reseller provider order was already attempted). */
  held: Array<{ ref: string; reason: string }>;
  /** Still awaiting balance, FIFO; `blocked` when something other than the balance stops them. */
  remaining: Array<{ ref: string; required: string; blocked?: 'data_not_confirmed' | 'day_cap' }>;
  balance: string | null;
  available: string | null;
  shortfall: string;
  sla: { notified: string[] };
}

/**
 * Finance release of `awaiting_balance` orders (admin endpoint / `pnpm rc:release`), SLA check and the
 * reconciliation view. The release re-reads the REAL balance, locks the waiting orders (FIFO by payment
 * time, FOR UPDATE SKIP LOCKED) and activates them through the idempotent activation path while the
 * balance and the caps allow. Concurrent runs cannot double-activate: claims are serialized on the
 * balance-state row and each order has a unique reseller provider attempt row.
 */
export class RcReleaseService {
  constructor(
    private readonly ctx: AppContext,
    private readonly rc: RcBalanceService,
    private readonly fulfillment: FulfillmentService,
  ) {}

  async releasePending(opts: { dryRun?: boolean; maxOrders?: number } = {}): Promise<ReleaseResult> {
    const dryRun = opts.dryRun ?? false;
    const maxOrders = Math.max(1, Math.min(opts.maxOrders ?? 50, SCAN_LIMIT));
    const currency = this.rc.currency;
    const caps = (await this.rc.limits.effective()).caps;
    const empty = { activated: [], failed: [], held: [] };
    const balance = await this.rc.readBalance();
    if (balance === null) {
      const waiting = await this.ctx.repos.rc.listAwaitingBalance(SCAN_LIMIT);
      const total = waiting.reduce((n, g) => n + g.requiredMinor, 0);
      return {
        status: 'rc_unavailable',
        dry_run: dryRun,
        currency,
        ...empty,
        remaining: waiting.map((g) => ({ ref: g.orderId, required: dec(g.requiredMinor) })),
        balance: null,
        available: null,
        shortfall: dec(total),
        sla: { notified: [] },
      };
    }

    const plan = await this.rc.serialize(() =>
      this.ctx.tx.run(async (tx) => {
        const now = this.ctx.clock.now();
        await tx.rc.lockState();
        await this.rc.sweepIn(tx, now);
        const reserved = await tx.rc.sumActiveReservations(now);
        const day = boliviaDayRange(boliviaDay(now));
        let budget =
          caps.maxDayMinor - (await tx.rc.sumLedgerBetween('rc_debit', day.from, day.to, currency));
        let available = balance - reserved;
        const claimed: Array<{ order: Order; required: number }> = [];
        const held: ReleaseResult['held'] = [];
        const remaining: ReleaseResult['remaining'] = [];
        let stopped = false;
        /** Required amount of the orders still waiting for balance (not blocked by missing data). */
        let waitingMinor = 0;
        for (const g of await tx.rc.listAwaitingBalance(SCAN_LIMIT, { lock: true })) {
          const order = await loadOrder(tx, g.orderId);
          const item = { ref: order.id, required: dec(g.requiredMinor) };
          if (stopped || claimed.length >= maxOrders) {
            remaining.push(item);
            waitingMinor += g.requiredMinor;
            continue;
          }
          if (!order.confirmation) {
            remaining.push({ ...item, blocked: 'data_not_confirmed' });
            continue;
          }
          const holdReason =
            g.currency !== currency
              ? 'rc_currency_mismatch'
              : g.requiredMinor > caps.maxOrderMinor
                ? 'rc_order_usd_cap_exceeded'
                : (await tx.rc.hasLedgerEntry(order.id, 'rc_order_attempt'))
                  ? 'rc_order_already_attempted'
                  : null;
          if (holdReason) {
            const reason = holdReason;
            if (!dryRun)
              await this.rc.holdIn(
                tx,
                order,
                reason,
                reason === 'rc_order_already_attempted' ? 'provisioning_failure' : 'cap_review',
              );
            held.push({ ref: order.id, reason });
            continue;
          }
          // Strict FIFO: the first order that does not fit stops the run (no overtaking).
          if (g.requiredMinor > budget) {
            remaining.push({ ...item, blocked: 'day_cap' });
            waitingMinor += g.requiredMinor;
            stopped = true;
            continue;
          }
          if (g.requiredMinor > available) {
            remaining.push(item);
            waitingMinor += g.requiredMinor;
            stopped = true;
            continue;
          }
          available -= g.requiredMinor;
          budget -= g.requiredMinor;
          claimed.push({
            order: dryRun ? order : await this.rc.claimIn(tx, order, g, balance, now),
            required: g.requiredMinor,
          });
        }
        return { claimed, held, remaining, waitingMinor };
      }),
    );

    const activated: ReleaseResult['activated'] = [];
    const failed: ReleaseResult['failed'] = [];
    if (dryRun) {
      for (const c of plan.claimed)
        activated.push({ ref: c.order.id, required: dec(c.required), rc_order_id: null });
    } else {
      for (const c of plan.claimed) {
        await this.fulfillment.provisionClaimed(c.order, balance);
        const final = await loadOrder(this.ctx.repos, c.order.id);
        if (final.state === 'active') {
          activated.push({
            ref: final.id,
            required: dec(c.required),
            rc_order_id: final.provisioningResult?.externalRef ?? null,
          });
          this.notifyCustomerActive(final);
        } else
          failed.push({ ref: final.id, reason: final.provisioningResult?.reason ?? 'activation_failed' });
      }
    }

    const after = dryRun || plan.claimed.length === 0 ? balance : await this.rc.readBalance();
    const snap = await this.rc.snapshot(after);
    const available = availableOf(snap);
    const shortfall = Math.max(0, plan.waitingMinor - (available ?? 0));
    const sla = dryRun ? { notified: [] } : await this.slaCheck();
    if (!dryRun) {
      this.rc.alerts.track('rc.release.completed', () => this.rc.alerts.releaseCompleted(snap, shortfall));
      this.rc.checkLowBalance(snap);
    }
    this.ctx.logger.info('rc release run', {
      outcome: dryRun ? 'dry_run' : 'done',
      activatedCount: activated.length,
      failedCount: failed.length,
      heldCount: plan.held.length,
      remainingCount: plan.remaining.length,
    });
    return {
      status: 'ok',
      dry_run: dryRun,
      currency,
      activated,
      failed,
      held: plan.held,
      remaining: plan.remaining,
      balance: snap.balanceMinor === null ? null : dec(snap.balanceMinor),
      available: available === null ? null : dec(available),
      shortfall: dec(shortfall),
      sla,
    };
  }

  /** Customer e-mail "licence active" + WhatsApp hook (no-op until an approved template exists). */
  private notifyCustomerActive(order: Order) {
    this.rc.alerts.track('rc.customer.license_active', async () => {
      const to = await this.rc.customerEmailOf(order);
      if (!to) {
        this.ctx.logger.warn('no customer e-mail on file; licence-active notice skipped', {
          orderId: order.id,
        });
      } else {
        const plugin = this.ctx.products.get(order.productType);
        const copy = licenseActiveEmailEs({
          orderId: order.id,
          plan: plugin.skus.find((x) => x.sku === order.sku)?.title ?? order.sku,
          seats: order.quantity,
          domain: typeof order.facts.domain === 'string' ? order.facts.domain : null,
        });
        const r = await accountsOf(this.ctx).email.send({
          to,
          ...copy,
          tag: 'rc_license_active',
          from: 'notices',
        });
        this.ctx.logger.info('licence-active notice', {
          orderId: order.id,
          outcome: r.ok ? 'sent' : r.reason,
        });
      }
      await this.rc.settings.whatsappHook.notifyLicenseActive(order.id);
    });
  }

  /**
   * awaiting_balance orders past their SLA (paid_at + 2 business hours): once per order, a finance alert
   * (e-mail + `rc.order.sla_breached`), a delay notice to the customer offering a refund, and a
   * `refund_option` board task (manual decision; nothing moves money).
   */
  async slaCheck(): Promise<{ notified: string[] }> {
    const now = this.ctx.clock.now();
    const notified: string[] = [];
    for (const g of await this.ctx.repos.rc.listSlaBreached(now, 50)) {
      const order = await this.ctx.tx.run(async (tx) => {
        if (!(await tx.rc.markSlaBreached(g.orderId, now))) return null;
        const o = await loadOrder(tx, g.orderId);
        await createBoardTask(tx, this.ctx, {
          kind: 'refund_option',
          reason: 'rc_activation_sla_breached',
          orderId: o.id,
          leadId: o.leadId,
          refs: {
            required: dec(g.requiredMinor),
            currency: g.currency,
            slaDueAt: g.slaDueAt?.toISOString() ?? '',
          },
          createdBy: ACTOR,
        });
        return o;
      });
      if (!order) continue;
      notified.push(order.id);
      const gate = { ...g, slaBreachedAt: now };
      this.rc.alerts.track('rc.order.sla_breached', async () => {
        const snap = await this.rc.snapshot();
        await this.rc.alerts.slaBreached(order, gate, snap, await this.rc.billingNameOf(order));
      });
      this.rc.alerts.track('rc.customer.activation_delay', async () => {
        const to = await this.rc.customerEmailOf(order);
        if (!to) {
          this.ctx.logger.warn('no customer e-mail on file; delay notice skipped', { orderId: order.id });
          return;
        }
        const r = await accountsOf(this.ctx).email.send({
          to,
          ...activationDelayEmailEs({ orderId: order.id }),
          tag: 'rc_activation_delay',
          from: 'notices',
        });
        this.ctx.logger.info('activation delay notice', {
          orderId: order.id,
          outcome: r.ok ? 'sent' : r.reason,
        });
      });
    }
    return { notified };
  }

  /**
   * Finance read: live balance vs reservations, awaiting orders, reseller provider ledger totals and the caps
   * in force.
   */
  async reconcile() {
    const limits = await this.rc.limits.effective();
    const snap = await this.rc.snapshot();
    const available = availableOf(snap);
    const awaiting = await this.ctx.repos.rc.awaitingBalanceTotals();
    const reservations = await this.ctx.repos.rc.reservationTotals();
    const ledger = await this.ctx.repos.rc.ledgerTotals();
    return {
      currency: this.rc.currency,
      rc_balance: snap.balanceMinor === null ? null : dec(snap.balanceMinor),
      balance_source: snap.balanceMinor === null ? 'unavailable' : 'live',
      reserved: dec(snap.reservedMinor),
      available: available === null ? null : dec(available),
      low_threshold: dec(this.rc.lowThresholdMinor()),
      awaiting_balance: { count: awaiting.count, required: dec(awaiting.sumRequiredMinor) },
      shortfall: dec(Math.max(0, awaiting.sumRequiredMinor - (available ?? 0))),
      reservations: reservations.map((r) => ({ status: r.status, count: r.count, amount: dec(r.sumMinor) })),
      ledger: ledger.map((l) => ({
        kind: l.kind,
        currency: l.currency,
        count: l.count,
        amount: dec(l.sumMinor),
      })),
      caps: {
        max_order_usd: dec(limits.maxOrderUsdMinor),
        max_day_usd: dec(limits.maxDayUsdMinor),
        fx_rate: rateToString(limits.fx.rateMicros),
        fx_stale: limits.fx.stale,
        order_cap: dec(limits.caps.maxOrderMinor),
        day_cap: dec(limits.caps.maxDayMinor),
      },
      notice:
        `Amounts in ${this.rc.currency} (reseller provider account currency) computed by code; caps are USD converted at fx_rate. ` +
        'rc_debit = amount the reseller provider reported (or the estimated cost when it reports none); reconcile against the reseller provider ' +
        'statement. Top-ups and refunds are done by humans outside the system.',
    };
  }
}
