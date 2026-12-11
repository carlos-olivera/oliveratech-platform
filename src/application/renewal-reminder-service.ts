import {
  type CustomerContact,
  dueMilestone,
  type ReminderChannel,
  type ReminderMilestone,
  reminderChannels,
  type Subscription,
} from '../domain/accounts.js';
import type { OutboxMessage } from '../domain/model.js';
import { decideSend } from '../domain/send-policy.js';
import { addBoliviaDays, boliviaDay, boliviaDayStart } from '../domain/time.js';
import { accountsOf, type AppContext, createBoardTask } from './context.js';
import type { CrmService } from './crm-service.js';
import type { MessagingService } from './messaging-service.js';

const ACTOR = 'system:renewal-reminders';

export interface ReminderPlanItem {
  subscriptionId: string;
  milestoneDays: ReminderMilestone;
  channel: ReminderChannel;
  /** queued: an outbox item was (or would be) created; skipped: recorded with a reason, nothing sent. */
  status: 'queued' | 'skipped';
  reason: string | null;
  band?: OutboxMessage['band'];
  messageId?: string;
}

/**
 * Renewal reminders (no auto-renew anywhere). For each subscription expiring in 30/15/7/1 La Paz
 * calendar days (terms under 12 months, i.e. the monthly plan: 7/1 only), creates outbox items: e-mail at every
 * milestone (see `emailTargets`: the contact e-mail confirmed at purchase first, the verified admin/billing
 * e-mails only when there is none), WhatsApp only at 1 day with an approved utility template. Idempotent per subscription
 * cycle (expires_at), milestone, channel and recipient.
 *
 * Approval: with RENEWAL_REMINDERS_REQUIRE_APPROVAL=true (default) every item waits for the board
 * (`draft_approval` task, `pnpm board approve-draft`). With false, items go through the normal send
 * policy (`decideSend`): only a transactional template to a customer with a recorded transactional
 * opt-in and no open money/legal case is sent automatically; anything else is still a draft.
 */
/**
 * E-mail recipients of a renewal reminder (owner decision, 11 Dec 2026: the contact e-mail is primary):
 *  1. the contact e-mail(s) the customer read back and confirmed before the QR (`source = order_contact`) — a
 *     valid target without an OTP;
 *  2. only when there is none: the VERIFIED e-mails (e.g. the admin address confirmed for provisioning, which
 *     exists by now since the subscription is active).
 * The EmailSender port carries a single recipient (no CC), so the admin address is a fallback, not a second
 * copy of every reminder: sending both would double each reminder, and the customer manages both addresses in
 * Mi cuenta.
 */
export function emailTargets(contacts: CustomerContact[]): CustomerContact[] {
  const emails = contacts.filter((c) => c.kind === 'email' && !c.removedAt);
  const primary = emails.filter((c) => c.source === 'order_contact');
  return primary.length > 0 ? primary : emails.filter((c) => c.verifiedAt !== null);
}

export class RenewalReminderService {
  constructor(
    private readonly ctx: AppContext,
    private readonly crm: CrmService,
    private readonly messaging: MessagingService,
  ) {}

  async run(opts: { dryRun: boolean }): Promise<{ day: string; dryRun: boolean; items: ReminderPlanItem[] }> {
    const { repos, clock } = this.ctx;
    const now = clock.now();
    const today = boliviaDay(now);
    const subs = await repos.subscriptions.listExpiringBetween(
      boliviaDayStart(addBoliviaDays(today, 1)),
      boliviaDayStart(addBoliviaDays(today, 31)),
      1000,
    );
    const items: ReminderPlanItem[] = [];
    for (const sub of subs) {
      const m = dueMilestone(sub.expiresAt, now, sub.termMonths);
      if (m === null) continue;
      try {
        items.push(...(await this.forSubscription(sub, m, opts.dryRun)));
      } catch (err) {
        this.ctx.logger.error('renewal reminder failed', { subscriptionId: sub.id, err });
      }
    }
    return { day: today, dryRun: opts.dryRun, items };
  }

  private async forSubscription(sub: Subscription, m: ReminderMilestone, dryRun: boolean) {
    const { repos } = this.ctx;
    const out: ReminderPlanItem[] = [];
    const customer = await repos.customers.get(sub.customerId);
    if (!customer || customer.erasedAt || customer.status === 'closed') return out;
    const lead = await repos.leads.get(customer.leadId);
    if (!lead || lead.erasedAt) return out;
    const existing = await repos.reminders.listForSubscription(sub.id);
    const already = (channel: ReminderChannel, contactId: string | null) =>
      existing.some(
        (r) =>
          r.cycleExpiresAt.getTime() === sub.expiresAt.getTime() &&
          r.milestoneDays === m &&
          r.channel === channel &&
          (r.contactId ?? null) === contactId,
      );
    const settings = accountsOf(this.ctx).reminders;

    for (const channel of reminderChannels(m)) {
      // Recipients (or the reason why there are none).
      let targets: Array<{ contactId: string | null; threadId: string | null }> = [];
      let skip: string | null = null;
      if (channel === 'email') {
        targets = emailTargets(await repos.contacts.listForCustomer(sub.customerId)).map((c) => ({
          contactId: c.id,
          threadId: null,
        }));
        if (targets.length === 0) skip = 'no_verified_email_contact';
      } else if (!settings.whatsappTemplate) skip = 'whatsapp_template_not_configured';
      else if (!this.ctx.whatsapp) skip = 'whatsapp_channel_disabled';
      else if (lead.contactChannel !== 'whatsapp' || !lead.contactHandle) skip = 'no_whatsapp_contact';
      else {
        const thread = (await repos.threads.listForLead(lead.id))
          .filter((t) => t.channel === 'whatsapp')
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
        targets = [{ contactId: null, threadId: thread?.id ?? null }];
      }

      if (skip) {
        if (already(channel, null)) continue;
        out.push({ subscriptionId: sub.id, milestoneDays: m, channel, status: 'skipped', reason: skip });
        if (!dryRun) {
          await repos.reminders.insertIfNew({
            id: this.ctx.ids.next('rmd'),
            subscriptionId: sub.id,
            cycleExpiresAt: sub.expiresAt,
            milestoneDays: m,
            channel,
            contactId: null,
            outboxId: null,
            status: 'skipped',
            reason: skip,
            createdAt: this.ctx.clock.now(),
          });
        }
        continue;
      }
      for (const t of targets) {
        if (already(channel, t.contactId)) continue;
        if (dryRun) {
          out.push({ subscriptionId: sub.id, milestoneDays: m, channel, status: 'queued', reason: null });
          continue;
        }
        const r = await this.queue(sub, m, channel, lead.id, t);
        if (r) out.push(r);
      }
    }
    return out;
  }

  private async queue(
    sub: Subscription,
    m: ReminderMilestone,
    channel: ReminderChannel,
    leadId: string,
    t: { contactId: string | null; threadId: string | null },
  ): Promise<ReminderPlanItem | null> {
    const { repos, clock, ids } = this.ctx;
    const now = clock.now();
    const reminderId = ids.next('rmd');
    // The idempotency row first: a concurrent or repeated run creates nothing twice.
    const inserted = await repos.reminders.insertIfNew({
      id: reminderId,
      subscriptionId: sub.id,
      cycleExpiresAt: sub.expiresAt,
      milestoneDays: m,
      channel,
      contactId: t.contactId,
      outboxId: null,
      status: 'queued',
      reason: null,
      createdAt: now,
    });
    if (!inserted) return null;
    const copy = this.messaging.reminderCopy(sub);
    const settings = accountsOf(this.ctx).reminders;
    const thread = t.threadId ? await repos.threads.get(t.threadId) : null;
    const decision = settings.requireApproval
      ? { band: 'draft_for_approval' as const, reasons: ['renewal_reminder_requires_approval'] }
      : decideSend({
          kind: 'transactional',
          templateId: 'renewal_reminder',
          body: copy.text,
          thread,
          orderState: null,
          orderPaid: false,
          hasMarketingConsent: await this.crm.hasConsent(leadId, 'marketing'),
          hasTransactionalOptIn: await this.crm.hasConsent(leadId, 'transactional'),
          openMoneyOrLegalCase: (await repos.cases.listOpenForLead(leadId)).some(
            (c) => c.involvesMoneyOrLegal,
          ),
          declaresNewCondition: false,
          now,
          replyWindowHours: this.ctx.rules.replyWindowHours,
          channelRules:
            channel === 'whatsapp' ? { freeTextWindowOpen: false, marketingAllowed: false } : null,
        });
    const msg: OutboxMessage = {
      id: ids.next('msg'),
      leadId,
      threadId: thread?.id ?? null,
      channel,
      kind: 'transactional',
      templateId: 'renewal_reminder',
      orderId: null,
      body: copy.text,
      band: decision.band,
      reasons: decision.reasons,
      status:
        decision.band === 'auto' ? 'approved' : decision.band === 'never' ? 'blocked' : 'pending_approval',
      createdBy: ACTOR,
      createdAt: now,
      decidedBy: decision.band === 'auto' ? 'system:send-policy' : null,
      decidedAt: decision.band === 'auto' ? now : null,
      contactId: t.contactId,
      subscriptionId: sub.id,
    };
    await repos.outbox.insert(msg);
    await repos.reminders.setOutbox(reminderId, msg.id);
    if (decision.band === 'draft_for_approval') {
      await createBoardTask(repos, this.ctx, {
        kind: 'draft_approval',
        reason: decision.reasons.join(','),
        leadId,
        refs: { messageId: msg.id, subscriptionId: sub.id, milestoneDays: String(m) },
        createdBy: ACTOR,
      });
    }
    let status: OutboxMessage['status'] = msg.status;
    if (decision.band === 'auto')
      status = (await this.messaging.deliverApproved(msg, 'system:send-policy')).status;
    this.ctx.logger.info('renewal reminder queued', {
      subscriptionId: sub.id,
      milestoneDays: m,
      channel,
      band: decision.band,
      status,
    });
    return {
      subscriptionId: sub.id,
      milestoneDays: m,
      channel,
      status: 'queued',
      reason: null,
      band: decision.band,
      messageId: msg.id,
    };
  }
}
