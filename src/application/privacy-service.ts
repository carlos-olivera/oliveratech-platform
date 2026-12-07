import { notFound } from '../domain/errors.js';
import { TERMINAL_STATES } from '../domain/order/state-machine.js';
import type { AppContext } from './context.js';
import type { CrmService } from './crm-service.js';

export const ANALYTICS_EMITTED_RETENTION_DAYS = 90;

/**
 * Data-subject rights and retention. Erasure removes conversational data and PII; orders and the
 * ledger keep non-PII references (ids, amounts) needed for accounting obligations.
 */
export class PrivacyService {
  constructor(
    private readonly ctx: AppContext,
    private readonly crm: CrmService,
  ) {}

  async exportSubject(leadId: string) {
    const { repos } = this.ctx;
    const lead = await repos.leads.get(leadId);
    if (!lead) throw notFound('Lead', leadId);
    return {
      lead,
      consents: await repos.consents.listForLead(leadId),
      threads: await repos.threads.listForLead(leadId),
      interactions: await repos.interactions.listForLead(leadId),
      followUps: await repos.followUps.listForLead(leadId),
      cases: await repos.cases.listForLead(leadId),
      orders: await repos.orders.listForLead(leadId),
      whatsappMessages: await repos.whatsappMessages.listForLead(leadId),
      workItems: await repos.workItems.listForLead(leadId),
      conversationInsights: await repos.insights.listForLead(leadId),
      // Handoff links without the token hash; web conversations are usage rows (no transcript exists).
      handoffLinks: (await repos.handoffs.listForLead(leadId)).map(({ tokenHash: _omit, ...h }) => h),
      webConversations: await repos.webConversations.listForLead(leadId),
    };
  }

  /** Board-only erasure (CLI). Returns what was done. */
  async eraseSubject(leadId: string) {
    const { repos, clock } = this.ctx;
    const lead = await repos.leads.get(leadId);
    if (!lead) throw notFound('Lead', leadId);
    const orders = await repos.orders.listForLead(leadId);
    // WhatsApp id (digits of the stored handle) to drop any not-yet-processed webhook data about them.
    const waId =
      lead.contactChannel === 'whatsapp' && lead.contactHandle ? lead.contactHandle.replace(/\D/g, '') : null;
    await this.ctx.tx.run(async (tx) => {
      // Lock the subject first: writers that attach data to a lead (the post-call webhook) lock the same
      // row, so they cannot slip rows in between the deletes below.
      await tx.leads.lockForUpdate(leadId);
      // Channel records reference threads/outbox, so they go first.
      await tx.whatsappMessages.deleteForLead(leadId);
      await tx.workItems.deleteForLead(leadId);
      if (waId && waId.length >= 6) await tx.whatsappEvents.deletePendingMentioning(waId);
      await tx.insights.deleteForLead(leadId); // before threads/lead (foreign keys)
      // Web usage rows stay (no PII) but lose the lead/handoff link; then links and handoffs go
      // (handoff_links reference threads).
      await tx.webConversations.unlinkLead(leadId);
      await tx.handoffs.deleteForLead(leadId);
      await tx.interactions.deleteForLead(leadId);
      await tx.threads.deleteForLead(leadId);
      await tx.followUps.deleteForLead(leadId);
      await tx.outbox.deleteForLead(leadId);
      await tx.boardTasks.redactForLead(leadId); // before cases are deleted (case-linked tasks)
      await tx.cases.deleteForLead(leadId);
      for (const o of orders) await tx.orders.redactPersonalData(o.id, clock.now());
      // Consents (source/evidence and any marketing opt-in) go with the subject in every case; an
      // erased subject can never be contacted again (no handle) and must not block future purges.
      await tx.consents.deleteForLead(leadId);
      if (orders.length === 0) {
        await tx.leads.delete(leadId);
      } else {
        // Keep a pseudonymous lead row so orders/ledger references stay valid; mark it erased so the
        // retention purge does not pick it up again.
        await tx.leads.update(leadId, { displayName: null, contactHandle: null });
        await tx.leads.markErased(leadId, clock.now());
      }
    });
    return { leadId, deleted: orders.length === 0, ordersRedacted: orders.length };
  }

  /**
   * Retention purge: leads inactive beyond the retention window, without current marketing
   * consent and without open (non-terminal) orders, are erased.
   */
  async purge(opts: { dryRun: boolean }) {
    const { repos, clock, rules } = this.ctx;
    const cutoff = new Date(clock.now().getTime() - rules.retentionDays * 86_400_000);
    const candidates = await repos.leads.listInactiveSince(cutoff);
    const purged: string[] = [];
    for (const lead of candidates) {
      if (await this.crm.hasConsent(lead.id, 'marketing')) continue;
      const orders = await repos.orders.listForLead(lead.id);
      const openOrder = orders.some(
        (o) => !TERMINAL_STATES.includes(o.state) && o.state !== 'expired' && o.state !== 'failed',
      );
      if (openOrder) continue;
      if (!opts.dryRun) await this.eraseSubject(lead.id);
      purged.push(lead.id);
    }
    // Analytics tables follow the same window: insights and KB-gap questions not seen since the cutoff
    // are deleted (whatever their status); emission dedupe rows are kept 90 days.
    const analytics = opts.dryRun
      ? null
      : {
          insightsDeleted: await repos.insights.deleteRecordedBefore(cutoff),
          questionsDeleted: await repos.unansweredQuestions.deleteNotSeenSince(cutoff),
          webConversationsDeleted: await repos.webConversations.deleteStartedBefore(cutoff),
          emittedDeleted: await repos.analytics.purgeEmittedBefore(
            new Date(clock.now().getTime() - ANALYTICS_EMITTED_RETENTION_DAYS * 86_400_000),
          ),
        };
    return {
      cutoff: cutoff.toISOString(),
      dryRun: opts.dryRun,
      count: purged.length,
      leadIds: purged,
      analytics,
    };
  }
}
