import { licenseActiveEmailEs } from '../domain/customer-copy.js';
import type { Order } from '../domain/model.js';
import { workspaceSetupDone } from '../domain/workspace-setup.js';
import type { LicenseActiveWhatsAppHook } from '../ports/reseller-provider.js';
import type { Repos } from '../ports/repositories.js';
import { accountsOf, type AppContext, createBoardTask } from './context.js';
import { customerNoticeEmail } from './customer-contacts.js';

const ACTOR = 'system:order-notices';
/** E-mail attempts before the notice is given up and a human is told (board task). */
export const LICENSE_NOTICE_MAX_ATTEMPTS = 5;
const LEASE_MS = 120_000;
/** Back-off of the e-mail retries: 1, 2, 4, 8 … minutes, at most one hour. */
const backoffMs = (attempts: number) => Math.min(60, 2 ** Math.max(0, attempts - 1)) * 60_000;
/** E-mail sender answers that no retry can fix. */
const PERMANENT_EMAIL_FAILURES = new Set(['email_not_configured']);
/** WhatsApp step claimed but its outcome never recorded (crash mid-send): never sent again. */
const WA_IN_PROGRESS = 'in_progress';

/**
 * "Licence active" customer notice — ONE path for every order that becomes `active` (instant activation
 * after payment, and finance release of `awaiting_balance` orders).
 *
 * Exactly once per order: `enqueueIn` writes an `order_notices` row (unique per order and kind) IN the
 * transaction that moves the order to `active`; `afterActive` processes it right after the commit; `sweep`
 * (every 5 minutes with the reseller provider housekeeping, and `pnpm rc:sla-check`) retries rows left pending by a crash or
 * a failed e-mail. A row is processed under a lease (atomic claim; a concurrent caller gets nothing):
 *  - e-mail: sent with the idempotency key `license-active-<orderId>` (a retry after a crash is delivered
 *    once by the e-mail service); transient failures are retried with back-off up to
 *    LICENSE_NOTICE_MAX_ATTEMPTS, then an `escalation` board task;
 *  - WhatsApp: the hook, at most once (the step is marked before the call; a crash mid-send is never
 *    re-sent — WhatsApp has no idempotency key).
 * Nothing here can block or roll back the activation: every failure is logged (ids and reason codes only).
 */
export class LicenseActiveNotifier {
  constructor(
    private readonly ctx: AppContext,
    private readonly whatsapp: LicenseActiveWhatsAppHook,
    /** Which activations get the notice (the wholesaler gate's product: workspace licences). */
    private readonly applies: (order: Order) => boolean,
  ) {}

  /** Inside the activation transaction (order just became `active`): the durable, unique notice row. */
  async enqueueIn(tx: Repos, order: Order, now: Date): Promise<void> {
    if (!this.applies(order)) return;
    await tx.orderNotices.insertIfNew({
      id: this.ctx.ids.next('ntc'),
      orderId: order.id,
      kind: 'license_active',
      status: 'pending',
      attempts: 0,
      nextAttemptAt: now,
      lockedUntil: null,
      lockToken: null,
      emailOutcome: null,
      whatsappOutcome: null,
      lastErrorCode: null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    });
  }

  /** Post-commit: processes the order's notice now (the sweep retries it otherwise). Never throws. */
  async afterActive(orderId: string): Promise<void> {
    try {
      const n = await this.ctx.repos.orderNotices.get(orderId, 'license_active');
      if (n) await this.process(n.id);
    } catch (err) {
      this.ctx.logger.error('licence-active notice failed; the sweep will retry', { orderId, err });
    }
  }

  /** Retries due notices (pending after a crash or a failed e-mail, or an expired lease). Never throws. */
  async sweep(limit = 50): Promise<{ processed: number }> {
    let processed = 0;
    try {
      for (const id of await this.ctx.repos.orderNotices.listDue(this.ctx.clock.now(), limit)) {
        try {
          if (await this.process(id)) processed++;
        } catch (err) {
          this.ctx.logger.error('licence-active notice failed; the sweep will retry', { noticeId: id, err });
        }
      }
    } catch (err) {
      this.ctx.logger.warn('licence-active notice sweep failed', { err });
    }
    return { processed };
  }

  /** One claimed attempt. Returns false when another worker holds the row (or it is finished). */
  private async process(id: string): Promise<boolean> {
    const { repos, clock, ids, logger } = this.ctx;
    const token = ids.next('lck');
    const claimedAt = clock.now();
    const n = await repos.orderNotices.claim(id, claimedAt, new Date(claimedAt.getTime() + LEASE_MS), token);
    if (!n) return false;
    const patch = (p: Parameters<Repos['orderNotices']['patchLeased']>[2]) =>
      repos.orderNotices.patchLeased(n.id, token, { ...p, updatedAt: clock.now() });

    const order = await repos.orders.get(n.orderId);
    if (!order || order.state !== 'active') {
      await patch({
        status: 'failed',
        lastErrorCode: 'order_not_active',
        lockToken: null,
        lockedUntil: null,
      });
      logger.warn('licence-active notice dropped', { orderId: n.orderId, errorCode: 'order_not_active' });
      return true;
    }

    // Workspace admin setup on this order (never enqueued together, see services.ts; defensive): it says «ya
    // está activa» only once the setup is done, and the setup sends its own account-created notice instead.
    if (!workspaceSetupDone(await repos.workspaceSetups.get(order.id))) {
      await patch({
        status: 'done',
        completedAt: clock.now(),
        emailOutcome: n.emailOutcome ?? 'skipped:workspace_setup',
        whatsappOutcome: n.whatsappOutcome ?? 'skipped:workspace_setup',
        lockToken: null,
        lockedUntil: null,
      });
      logger.warn('licence-active notice skipped', {
        orderId: order.id,
        errorCode: 'workspace_setup_pending',
      });
      return true;
    }

    let emailOutcome = n.emailOutcome;
    let lastError: string | null = null;
    if (emailOutcome === null) {
      const r = await this.sendEmail(order);
      if (r.final) emailOutcome = r.outcome;
      else lastError = r.outcome;
      await patch({ emailOutcome, lastErrorCode: lastError });
      logger.info('licence-active notice e-mail', { orderId: order.id, outcome: r.outcome });
    }

    let waOutcome = n.whatsappOutcome;
    if (waOutcome === WA_IN_PROGRESS) {
      // A previous attempt crashed while sending: it may have gone out, so it is never repeated.
      waOutcome = 'interrupted';
      await patch({ whatsappOutcome: waOutcome });
    } else if (waOutcome === null) {
      await patch({ whatsappOutcome: WA_IN_PROGRESS });
      try {
        const r = await this.whatsapp.notifyLicenseActive(order.id);
        waOutcome = (r.reason ? `${r.status}:${r.reason}` : r.status).slice(0, 80);
      } catch (err) {
        logger.error('licence-active whatsapp notice failed', { orderId: order.id, err });
        waOutcome = 'failed:exception';
      }
      await patch({ whatsappOutcome: waOutcome });
      logger.info('licence-active notice whatsapp', { orderId: order.id, outcome: waOutcome });
    }

    const now = clock.now();
    if (emailOutcome !== null) {
      await patch({ status: 'done', completedAt: now, lockToken: null, lockedUntil: null });
      return true;
    }
    if (n.attempts >= LICENSE_NOTICE_MAX_ATTEMPTS) {
      await patch({ status: 'failed', completedAt: now, lockToken: null, lockedUntil: null });
      await createBoardTask(repos, this.ctx, {
        kind: 'escalation',
        reason: 'license_active_notice_failed',
        orderId: order.id,
        leadId: order.leadId,
        refs: { errorCode: lastError ?? 'unknown' },
        createdBy: ACTOR,
      });
      logger.error('licence-active notice given up', { orderId: order.id, errorCode: lastError });
      return true;
    }
    await patch({
      status: 'pending',
      nextAttemptAt: new Date(now.getTime() + backoffMs(n.attempts)),
      lockToken: null,
      lockedUntil: null,
    });
    return true;
  }

  /** `final`: recorded as the e-mail outcome (sent, or nothing a retry could fix); else retried. */
  private async sendEmail(order: Order): Promise<{ final: boolean; outcome: string }> {
    const to = await customerNoticeEmail(this.ctx.repos, order);
    if (!to) return { final: true, outcome: 'no_customer_email' };
    let plan = order.sku;
    try {
      plan = this.ctx.products.sku(order.productType, order.sku).title;
    } catch {
      // unknown SKU: keep the code
    }
    const copy = licenseActiveEmailEs({
      orderId: order.id,
      plan,
      seats: order.quantity,
      domain: typeof order.facts.domain === 'string' ? order.facts.domain : null,
    });
    const r = await accountsOf(this.ctx).email.send({
      to,
      ...copy,
      tag: 'rc_license_active',
      from: 'notices',
      idempotencyKey: `license-active-${order.id}`,
    });
    if (r.ok) return { final: true, outcome: 'sent' };
    return { final: PERMANENT_EMAIL_FAILURES.has(r.reason), outcome: r.reason.slice(0, 80) };
  }
}
