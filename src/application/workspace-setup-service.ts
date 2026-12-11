import { workspaceAccountCreatedEmailEs, workspaceDnsReminderEmailEs } from '../domain/customer-copy.js';
import type { Order } from '../domain/model.js';
import {
  hasGoogleVerificationTxt,
  isGoogleMx,
  type WorkspaceSetup,
  workspaceSetupBackoffMs,
} from '../domain/workspace-setup.js';
import type { RcWorkspaceOrderDetails, ResellerProviderClient } from '../ports/reseller-provider.js';
import type { Repos } from '../ports/repositories.js';
import { accountsOf, type AppContext, createBoardTask, type WorkspaceAdminSetupSettings } from './context.js';
import {
  orderDomain,
  resolveWorkspaceAdminData,
  workspaceAdminSetupApplies,
  workspaceContactEmail,
} from './workspace-admin-data.js';

const ACTOR = 'system:workspace-setup';
const LEASE_MS = 120_000;
/** E-mail sender answers that no retry can fix. */
const PERMANENT_EMAIL_FAILURES = new Set(['email_not_configured']);
const HOUR_MS = 3_600_000;
/** DNS reminders after the account-created notice, and the human escalation. */
export const DNS_REMINDER_FIRST_MS = 24 * HOUR_MS;
export const DNS_REMINDER_SECOND_MS = 72 * HOUR_MS;
export const DNS_ESCALATION_MS = 7 * 24 * HOUR_MS;

type Patch = Parameters<Repos['workspaceSetups']['patchLeased']>[2];

/**
 * Google Workspace admin setup after the reseller provider order (OT_RC_ADMIN_SETUP_ENABLED,
 * docs/workspace-admin-setup.md):
 *  1. `enqueueIn` writes ONE `workspace_setups` row (unique per order) in the transaction that makes a new
 *     Workspace order `active` — the direct activation after payment and the release of an order held for
 *     balance share that path (FulfillmentService.provisionClaimed);
 *  2. `afterActive` (post-commit) and `sweep` (CLI `pnpm rc:workspace-setup`, server housekeeping) process due
 *     rows under a lease: the admin-add call (transient failures retried with exponential back-off, and the
 *     order details read back BEFORE every retry, since a timeout may have created the admin; permanent
 *     failures and exhausted retries → `failed` + board task), then the account-created e-mail to the
 *     contact e-mail (idempotency key; counted as sent only when the e-mail provider accepted it);
 *  3. `checkDomains` (same CLI) watches the public DNS of domains awaiting verification: TXT
 *     `google-site-verification=` and Google MX → `active`; reminders after 24 h and 72 h (once each), a board
 *     task after 7 days (once).
 * Never handles a password. Logs ids, reason codes and provider status codes only.
 */
export class WorkspaceSetupService {
  constructor(
    private readonly ctx: AppContext,
    private readonly settings: WorkspaceAdminSetupSettings,
    private readonly client: ResellerProviderClient,
  ) {}

  applies(order: Order): boolean {
    return workspaceAdminSetupApplies(this.ctx, order);
  }

  /** Inside the activation transaction: the durable setup row (exactly once per order). */
  async enqueueIn(tx: Repos, order: Order, rcOrderId: string, now: Date): Promise<void> {
    if (!this.applies(order)) return;
    await tx.workspaceSetups.insertIfNew({
      orderId: order.id,
      rcOrderId,
      status: 'admin_pending',
      attempts: 0,
      noticeAttempts: 0,
      nextAttemptAt: now,
      lockedUntil: null,
      lockToken: null,
      lastErrorCode: null,
      providerCurrentStatus: null,
      providerOrderStatus: null,
      adminCreatedAt: null,
      noticeSentAt: null,
      reminder24hSentAt: null,
      reminder72hSentAt: null,
      escalatedAt: null,
      dnsTxtFoundAt: null,
      dnsMxFoundAt: null,
      createdAt: now,
      updatedAt: now,
    });
  }

  /** Post-commit: runs the setup of the order now (the sweep retries it otherwise). Never throws. */
  async afterActive(orderId: string): Promise<void> {
    try {
      await this.process(orderId);
    } catch (err) {
      this.ctx.logger.error('workspace setup failed; the sweep will retry', { orderId, err });
    }
  }

  /** Due admin calls (retries, rows left by a crash) and pending notices. Never throws. */
  async sweep(limit = 50): Promise<{ processed: number }> {
    let processed = 0;
    try {
      for (const id of await this.ctx.repos.workspaceSetups.listDue(this.ctx.clock.now(), limit)) {
        try {
          if (await this.process(id)) processed++;
        } catch (err) {
          this.ctx.logger.error('workspace setup failed; the sweep will retry', { orderId: id, err });
        }
      }
    } catch (err) {
      this.ctx.logger.warn('workspace setup sweep failed', { err });
    }
    return { processed };
  }

  /** One claimed run. False when another worker holds the row, it is not due or nothing is left to do. */
  private async process(orderId: string): Promise<boolean> {
    const { repos, clock, ids } = this.ctx;
    const token = ids.next('lck');
    const now = clock.now();
    const claimed = await repos.workspaceSetups.claim(
      orderId,
      now,
      new Date(now.getTime() + LEASE_MS),
      token,
    );
    if (!claimed) return false;
    const order = await repos.orders.get(orderId);
    let s: WorkspaceSetup | null = claimed;
    if (!order) {
      await this.fail(claimed, token, null, 'order_missing');
      return true;
    }
    if (s.status === 'admin_pending') {
      s = await this.adminStep(s, token, order);
      // Same lease: the notice goes out right after the admin was created (one more notice attempt).
      if (s?.status === 'admin_created') {
        s = { ...s, noticeAttempts: s.noticeAttempts + 1 };
        await this.patch(s.orderId, token, { noticeAttempts: s.noticeAttempts });
      }
    }
    if (s?.status === 'admin_created') await this.noticeStep(s, token, order);
    return true;
  }

  private async patch(orderId: string, token: string, p: Patch): Promise<boolean> {
    return this.ctx.repos.workspaceSetups.patchLeased(orderId, token, {
      ...p,
      updatedAt: this.ctx.clock.now(),
    });
  }

  private readonly release = { lockedUntil: null, lockToken: null } as const;

  /** Returns the row as left by this step (null when it ended `failed` or the lease was lost). */
  private async adminStep(s: WorkspaceSetup, token: string, order: Order): Promise<WorkspaceSetup | null> {
    // A previous attempt may have created the admin (timeout, 5xx, crash mid-call): read the order back
    // first and never call admin add again for an order that no longer waits for its admin.
    if (s.attempts > 1) {
      const d = await this.client.getWorkspaceOrderDetails(s.rcOrderId);
      if (!d.ok) return this.retryLater(s, token, order, `details_${d.reason}`.slice(0, 80));
      if (!d.waitingForAdmin) return this.created(s, token, d, 'detected');
    }
    const data = await resolveWorkspaceAdminData(this.ctx.repos, order);
    if (!data.ok) {
      // Should not happen (issue_charge checks it): data confirmed before the flag was on, or erased.
      await this.fail(s, token, order, 'admin_data_missing', { problems: data.problems.join(',') });
      return null;
    }
    const r = await this.client.addWorkspaceAdmin({
      orderId: order.id,
      rcOrderId: s.rcOrderId,
      ...data.data,
    });
    if (r.ok) {
      const d = await this.client.getWorkspaceOrderDetails(s.rcOrderId);
      return this.created(s, token, d, 'created');
    }
    if (r.kind === 'transient') return this.retryLater(s, token, order, r.reason);
    await this.fail(s, token, order, r.reason);
    return null;
  }

  private async created(
    s: WorkspaceSetup,
    token: string,
    d: RcWorkspaceOrderDetails,
    how: 'created' | 'detected',
  ): Promise<WorkspaceSetup | null> {
    const now = this.ctx.clock.now();
    const p: Patch = {
      status: 'admin_created',
      adminCreatedAt: now,
      lastErrorCode: null,
      nextAttemptAt: now,
      ...(d.ok ? { providerCurrentStatus: d.currentStatus, providerOrderStatus: d.orderStatus } : {}),
    };
    if (!(await this.patch(s.orderId, token, p))) return null;
    this.ctx.logger.info('workspace admin created', {
      orderId: s.orderId,
      outcome: how,
      attempts: s.attempts,
      providerCurrentStatus: d.ok ? d.currentStatus : null,
      providerOrderStatus: d.ok ? d.orderStatus : null,
    });
    return { ...s, ...p } as WorkspaceSetup;
  }

  /** Transient failure: back-off retry, or `failed` once the attempts are used up. */
  private async retryLater(
    s: WorkspaceSetup,
    token: string,
    order: Order,
    reason: string,
  ): Promise<WorkspaceSetup | null> {
    if (s.attempts >= this.settings.maxAttempts) {
      await this.fail(s, token, order, reason, { retriesExhausted: 'true' });
      return null;
    }
    const next = new Date(
      this.ctx.clock.now().getTime() + workspaceSetupBackoffMs(s.attempts, this.settings.backoffBaseMs),
    );
    await this.patch(s.orderId, token, { lastErrorCode: reason, nextAttemptAt: next, ...this.release });
    this.ctx.logger.warn('workspace admin setup will be retried', {
      orderId: s.orderId,
      errorCode: reason,
      attempts: s.attempts,
      nextAttemptAt: next.toISOString(),
    });
    return null;
  }

  /** Permanent: `failed` + one board task (the order stays "en configuración" for the customer). */
  private async fail(
    s: WorkspaceSetup,
    token: string,
    order: Order | null,
    reason: string,
    refs: Record<string, string> = {},
  ): Promise<void> {
    await this.ctx.tx.run(async (tx) => {
      const ok = await tx.workspaceSetups.patchLeased(s.orderId, token, {
        status: 'failed',
        lastErrorCode: reason.slice(0, 80),
        nextAttemptAt: null,
        updatedAt: this.ctx.clock.now(),
        ...this.release,
      });
      if (!ok) return;
      await createBoardTask(tx, this.ctx, {
        kind: 'provisioning_failure',
        reason: 'workspace_admin_setup_failed',
        orderId: s.orderId,
        leadId: order?.leadId ?? null,
        refs: {
          errorCode: reason.slice(0, 80),
          rcOrderId: s.rcOrderId,
          attempts: String(s.attempts),
          ...refs,
        },
        createdBy: ACTOR,
      });
    });
    this.ctx.logger.error('workspace admin setup failed', {
      orderId: s.orderId,
      errorCode: reason,
      attempts: s.attempts,
    });
  }

  /** Account-created e-mail to the contact e-mail; then `awaiting_domain_verification`. */
  private async noticeStep(s: WorkspaceSetup, token: string, order: Order): Promise<void> {
    const { clock, logger } = this.ctx;
    const domain = orderDomain(order);
    const contact = domain ? await workspaceContactEmail(this.ctx.repos, order, domain) : null;
    const adminEmail = order.confirmation?.values.adminEmail ?? null;
    let outcome: string;
    let final: boolean;
    if (!domain || !contact || !adminEmail) {
      outcome = 'no_contact_email';
      final = true;
    } else {
      const r = await accountsOf(this.ctx).email.send({
        to: contact,
        ...workspaceAccountCreatedEmailEs({
          firstName: order.confirmation?.values.adminFirstName ?? null,
          domain,
          adminEmail,
          contactEmail: contact,
        }),
        tag: 'workspace_account_created',
        from: 'notices',
        idempotencyKey: `workspace-account-created-${order.id}`,
      });
      outcome = r.ok ? 'sent' : r.reason.slice(0, 80);
      final = r.ok || PERMANENT_EMAIL_FAILURES.has(r.reason);
    }
    logger.info('workspace account-created notice e-mail', { orderId: order.id, outcome });
    const now = clock.now();
    if (outcome === 'sent') {
      await this.patch(s.orderId, token, {
        status: 'awaiting_domain_verification',
        noticeSentAt: now,
        lastErrorCode: null,
        nextAttemptAt: null,
        ...this.release,
      });
      return;
    }
    if (final || s.noticeAttempts >= this.settings.noticeMaxAttempts) {
      // The account exists: the DNS watch still runs; a person tells the customer the next steps.
      await this.ctx.tx.run(async (tx) => {
        const ok = await tx.workspaceSetups.patchLeased(s.orderId, token, {
          status: 'awaiting_domain_verification',
          lastErrorCode: `notice_${outcome}`.slice(0, 80),
          nextAttemptAt: null,
          updatedAt: now,
          ...this.release,
        });
        if (!ok) return;
        await createBoardTask(tx, this.ctx, {
          kind: 'escalation',
          reason: 'workspace_account_notice_failed',
          orderId: order.id,
          leadId: order.leadId,
          refs: { errorCode: outcome },
          createdBy: ACTOR,
        });
      });
      logger.error('workspace account-created notice given up', { orderId: order.id, errorCode: outcome });
      return;
    }
    await this.patch(s.orderId, token, {
      lastErrorCode: `notice_${outcome}`.slice(0, 80),
      nextAttemptAt: new Date(
        now.getTime() + workspaceSetupBackoffMs(s.noticeAttempts, this.settings.backoffBaseMs),
      ),
      ...this.release,
    });
  }

  /**
   * DNS watch of domains awaiting verification (public TXT and MX). We cannot see the console's "Verify"
   * click: both records published → `active`. Reminders to the contact e-mail after 24 h and after 72 h
   * (each at most once, only the missing records listed), one board task after 7 days. Never throws.
   */
  async checkDomains(limit = 100): Promise<{
    checked: number;
    activated: string[];
    reminded: string[];
    escalated: string[];
  }> {
    const out = {
      checked: 0,
      activated: [] as string[],
      reminded: [] as string[],
      escalated: [] as string[],
    };
    let rows: WorkspaceSetup[];
    try {
      rows = await this.ctx.repos.workspaceSetups.listAwaitingDomain(limit);
    } catch (err) {
      this.ctx.logger.warn('workspace domain check failed', { err });
      return out;
    }
    for (const s of rows) {
      try {
        const r = await this.checkDomain(s);
        out.checked++;
        if (r === 'active') out.activated.push(s.orderId);
        else if (r === 'reminded') out.reminded.push(s.orderId);
        else if (r === 'escalated') out.escalated.push(s.orderId);
      } catch (err) {
        this.ctx.logger.error('workspace domain check failed', { orderId: s.orderId, err });
      }
    }
    return out;
  }

  private async checkDomain(s: WorkspaceSetup): Promise<'active' | 'reminded' | 'escalated' | 'waiting'> {
    const { repos, clock, logger } = this.ctx;
    const now = clock.now();
    const order = await repos.orders.get(s.orderId);
    const domain = order ? orderDomain(order) : null;
    if (!order || !domain) {
      // Erased subject (facts redacted): nothing left to watch or remind.
      await repos.workspaceSetups.transition(
        s.orderId,
        'awaiting_domain_verification',
        'failed',
        now,
        'order_redacted',
      );
      return 'waiting';
    }
    const dns = this.settings.dns;
    const [txt, mx] = await Promise.all([
      dns.resolveTxt(domain).catch(() => null),
      dns.resolveMx(domain).catch(() => null),
    ]);
    const txtOk = txt !== null && hasGoogleVerificationTxt(txt);
    const mxOk = mx !== null && mx.length > 0 && mx.every(isGoogleMx);
    if (txtOk && !s.dnsTxtFoundAt) await repos.workspaceSetups.markOnce(s.orderId, 'dnsTxtFoundAt', now);
    if (mxOk && !s.dnsMxFoundAt) await repos.workspaceSetups.markOnce(s.orderId, 'dnsMxFoundAt', now);
    if (txtOk && mxOk) {
      await repos.workspaceSetups.transition(s.orderId, 'awaiting_domain_verification', 'active', now);
      logger.info('workspace domain records found', { orderId: s.orderId, outcome: 'active' });
      return 'active';
    }
    const since = (s.noticeSentAt ?? s.adminCreatedAt ?? s.createdAt).getTime();
    const age = now.getTime() - since;
    if (age >= DNS_ESCALATION_MS) {
      if (s.escalatedAt) return 'waiting';
      const done = await this.ctx.tx.run(async (tx) => {
        if (!(await tx.workspaceSetups.markOnce(s.orderId, 'escalatedAt', now))) return false;
        await createBoardTask(tx, this.ctx, {
          kind: 'account_review',
          reason: 'workspace_domain_not_verified',
          orderId: s.orderId,
          leadId: order.leadId,
          refs: { missing: [txtOk ? '' : 'txt', mxOk ? '' : 'mx'].filter(Boolean).join(',') },
          createdBy: ACTOR,
        });
        return true;
      });
      return done ? 'escalated' : 'waiting';
    }
    // Reminders only after the account-created notice actually went out.
    if (!s.noticeSentAt) return 'waiting';
    const which =
      age >= DNS_REMINDER_SECOND_MS && !s.reminder72hSentAt
        ? '72h'
        : age >= DNS_REMINDER_FIRST_MS && !s.reminder24hSentAt && !s.reminder72hSentAt
          ? '24h'
          : null;
    if (!which) return 'waiting';
    const to = await workspaceContactEmail(repos, order, domain);
    if (!to) return 'waiting';
    const r = await accountsOf(this.ctx).email.send({
      to,
      ...workspaceDnsReminderEmailEs({
        firstName: order.confirmation?.values.adminFirstName ?? null,
        domain,
        missingTxt: !txtOk,
        missingMx: !mxOk,
      }),
      tag: 'workspace_dns_reminder',
      from: 'notices',
      idempotencyKey: `workspace-dns-${which}-${order.id}`,
    });
    logger.info('workspace dns reminder e-mail', {
      orderId: order.id,
      reminder: which,
      outcome: r.ok ? 'sent' : r.reason,
    });
    // Counted only when the e-mail provider accepted it; otherwise the next run tries again.
    if (!r.ok) return 'waiting';
    await repos.workspaceSetups.markOnce(
      s.orderId,
      which === '72h' ? 'reminder72hSentAt' : 'reminder24hSentAt',
      now,
    );
    return 'reminded';
  }
}
