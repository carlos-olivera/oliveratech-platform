import { emailHash } from '../domain/accounts.js';
import { notFound } from '../domain/errors.js';
import { TERMINAL_STATES } from '../domain/order/state-machine.js';
import { type AccountService, vendorOrderRefs } from './account-service.js';
import { accountsOf, type AppContext } from './context.js';
import type { CrmService } from './crm-service.js';

/** Erasure of a customer whose subscriptions are not all cancelled: nothing erased, a human case instead. */
export interface ErasureDeferred {
  leadId: string;
  deferred: true;
  reason: 'vendor_subscription_active';
  caseId: string;
  subscriptionIds: string[];
  vendorOrderRefs: string[];
}
export interface ErasureDone {
  leadId: string;
  deferred?: false;
  deleted: boolean;
  ordersRedacted: number;
}

export const ANALYTICS_EMITTED_RETENTION_DAYS = 90;
/** OTP challenges are kept 24 h (rate limits look back one day), then deleted. */
export const OTP_RETENTION_HOURS = 24;
/** Sessions are deleted 7 days after they expired or were revoked. */
export const SESSION_RETENTION_DAYS = 7;

/**
 * Data-subject rights and retention. Erasure removes conversational data and PII; orders and the
 * ledger keep non-PII references (ids, amounts) needed for accounting obligations, and invoice/receipt
 * rows keep their razón social / NIT snapshot (about TAX_INVOICE_RETENTION_YEARS, to be confirmed with a
 * lawyer).
 */
export class PrivacyService {
  constructor(
    private readonly ctx: AppContext,
    private readonly crm: CrmService,
    private readonly accounts: AccountService,
  ) {}

  async exportSubject(leadId: string) {
    const { repos } = this.ctx;
    const lead = await repos.leads.get(leadId);
    if (!lead) throw notFound('Lead', leadId);
    const orders = await repos.orders.listForLead(leadId);
    return {
      lead,
      consents: await repos.consents.listForLead(leadId),
      threads: await repos.threads.listForLead(leadId),
      interactions: await repos.interactions.listForLead(leadId),
      followUps: await repos.followUps.listForLead(leadId),
      cases: await repos.cases.listForLead(leadId),
      orders,
      // Who the tax invoices were issued to (kept on erasure as part of the fiscal record).
      billingIdentities: await repos.billingIdentities.listForOrders(orders.map((o) => o.id)),
      // Contact e-mail / mobile confirmed for each purchase (payment and activation notices).
      orderContacts: (await Promise.all(orders.map((o) => repos.orderContacts.get(o.id)))).filter(
        (c) => c !== null,
      ),
      // Workspace admin setup status rows (ids, codes, timestamps; the admin names are in the confirmation).
      workspaceSetups: await repos.workspaceSetups.listForOrders(orders.map((o) => o.id)),
      whatsappMessages: await repos.whatsappMessages.listForLead(leadId),
      workItems: await repos.workItems.listForLead(leadId),
      conversationInsights: await repos.insights.listForLead(leadId),
      // Handoff links without the token hash; web conversations are usage rows (no transcript exists).
      handoffLinks: (await repos.handoffs.listForLead(leadId)).map(({ tokenHash: _omit, ...h }) => h),
      webConversations: await repos.webConversations.listForLead(leadId),
      account: await this.exportAccount(leadId),
    };
  }

  /** Customer account of the subject (contacts, subscriptions, documents, sessions without token hashes). */
  private async exportAccount(leadId: string) {
    const { repos } = this.ctx;
    const customer = await repos.customers.getByLead(leadId);
    if (!customer) return null;
    const subscriptions = await repos.subscriptions.listForCustomer(customer.id);
    const reminders = [];
    for (const sub of subscriptions) reminders.push(...(await repos.reminders.listForSubscription(sub.id)));
    return {
      customer,
      contacts: await repos.contacts.listForCustomer(customer.id),
      subscriptions,
      documents: await repos.invoices.listForCustomer(customer.id),
      sessions: (await repos.sessions.listForCustomer(customer.id)).map(({ tokenHash: _omit, ...x }) => x),
      renewalReminders: reminders,
    };
  }

  /**
   * Board-only erasure (CLI). Returns what was done.
   *
   * A customer with any subscription that is not `cancelled` is not erased (owner decision, 6 Dec 2026):
   * the service must first be cancelled at the vendor (reseller provider) by a human. The erasure case and
   * board task are opened (or the open one reused) and a `deferred` result is returned with nothing
   * deleted. After the human cancelled at the vendor and ran `subscription-cancel`, running this again
   * completes the erasure.
   */
  async eraseSubject(leadId: string, actor = 'board:erase-subject'): Promise<ErasureDone | ErasureDeferred> {
    const { repos, clock } = this.ctx;
    const lead = await repos.leads.get(leadId);
    if (!lead) throw notFound('Lead', leadId);
    const orders = await repos.orders.listForLead(leadId);
    // WhatsApp id (digits of the stored handle) to drop any not-yet-processed webhook data about them.
    const waId =
      lead.contactChannel === 'whatsapp' && lead.contactHandle ? lead.contactHandle.replace(/\D/g, '') : null;
    const deferred = await this.ctx.tx.run(async (tx): Promise<ErasureDeferred | null> => {
      // Lock the subject first: writers that attach data to a lead (the post-call webhook, paid-order
      // application) lock the same row, so they cannot slip rows in between the checks and deletes below.
      await tx.leads.lockForUpdate(leadId);
      // Customer account first (its rows reference outbox, contacts and handoff links). Kept: invoice and
      // receipt rows (tax records: ids, SIAT number, CUF, document reference, date, razón social/NIT
      // snapshot), order links and cancelled subscription rows without the domain; the customer row stays
      // pseudonymous (legal name/NIT/domain nulled, closed, erased_at set).
      // Billing identities stay (who the tax invoices were issued to: fiscal record); the delivery
      // e-mail is not part of it and is removed.
      for (const b of await tx.billingIdentities.listForOrders(orders.map((o) => o.id)))
        if (b.invoiceEmail)
          await tx.billingIdentities.upsert({ ...b, invoiceEmail: null, updatedAt: clock.now() });
      const customer = await tx.customers.getByLead(leadId);
      if (customer && !customer.erasedAt) {
        const live = (await tx.subscriptions.listForCustomer(customer.id)).filter(
          (s) => s.status !== 'cancelled',
        );
        if (live.length > 0) {
          // Never half-erase: the vendor service is still running. A human cancels it first.
          const { caseId } = await this.accounts.ensureErasureCase(tx, customer, actor);
          return {
            leadId,
            deferred: true,
            reason: 'vendor_subscription_active',
            caseId,
            subscriptionIds: live.map((s) => s.id),
            vendorOrderRefs: vendorOrderRefs(live),
          };
        }
      }
      if (customer) {
        const pepper = accountsOf(this.ctx).pepper;
        for (const c of await tx.contacts.listForCustomer(customer.id))
          if (c.kind === 'email' && pepper) await tx.otp.deleteForEmail(emailHash(pepper, c.value));
        for (const sub of await tx.subscriptions.listForCustomer(customer.id)) {
          await tx.reminders.deleteForSubscription(sub.id);
          // Already cancelled (checked above); the domain goes with the subject.
          if (sub.domain !== null)
            await tx.subscriptions.update(sub.id, { domain: null, updatedAt: clock.now() });
        }
        await tx.outbox.deleteForCustomer(customer.id);
        await tx.sessions.deleteForCustomer(customer.id);
        await tx.webConversations.deleteLinksForCustomer(customer.id);
        await tx.contacts.deleteForCustomer(customer.id);
        await tx.customers.markErased(customer.id, clock.now());
      }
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
      // Purchase contacts (e-mail / mobile for the payment and activation notices) go with the subject.
      await tx.orderContacts.deleteForOrders(orders.map((o) => o.id));
      await tx.orderLookupCodes.deleteForOrders(orders.map((o) => o.id));
      // Contact verification codes of the lead (HMACs only; they reference the lead row).
      await tx.contactVerifications.deleteForLead(leadId);
      // Also erases the Workspace admin first/last name (confirmation values) and the domain (facts); the
      // workspace_setups rows hold no personal data and stop being watched once the domain is gone.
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
      return null;
    });
    if (deferred) {
      this.ctx.logger.info('erasure deferred: subscriptions not cancelled at the vendor yet', {
        leadId,
        caseId: deferred.caseId,
      });
      return deferred;
    }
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
    const deferred: string[] = [];
    for (const lead of candidates) {
      if (await this.crm.hasConsent(lead.id, 'marketing')) continue;
      const orders = await repos.orders.listForLead(lead.id);
      const openOrder = orders.some(
        (o) => !TERMINAL_STATES.includes(o.state) && o.state !== 'expired' && o.state !== 'failed',
      );
      if (openOrder) continue;
      // A customer whose subscription is current (or ended inside the window) is not inactive.
      const customer = await repos.customers.getByLead(lead.id);
      if (
        customer &&
        !customer.erasedAt &&
        (await repos.subscriptions.listForCustomer(customer.id)).some((s) => s.expiresAt > cutoff)
      )
        continue;
      // A subscription not cancelled yet blocks erasure (cancel at the vendor first): eraseSubject opens
      // or reuses the human erasure case and the lead is reported as deferred, not purged.
      const blocked = opts.dryRun
        ? !!customer &&
          !customer.erasedAt &&
          (await repos.subscriptions.listForCustomer(customer.id)).some((s) => s.status !== 'cancelled')
        : (await this.eraseSubject(lead.id, 'system:privacy-purge')).deferred === true;
      (blocked ? deferred : purged).push(lead.id);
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
    const accounts = opts.dryRun
      ? null
      : {
          otpChallengesDeleted: await repos.otp.deleteCreatedBefore(
            new Date(clock.now().getTime() - OTP_RETENTION_HOURS * 3_600_000),
          ),
          sessionsDeleted: await repos.sessions.deleteEndedBefore(
            new Date(clock.now().getTime() - SESSION_RETENTION_DAYS * 86_400_000),
          ),
          // Purchase contacts only serve the payment/activation notices: gone after the retention window
          // (the account keeps its own contacts).
          orderContactsDeleted: await repos.orderContacts.deleteUpdatedBefore(cutoff),
          // find_my_order one-time codes: useless once expired (HMACs only, but no reason to keep them).
          orderLookupCodesDeleted: await repos.orderLookupCodes.deleteExpiredBefore(clock.now()),
          // Contact verification codes: kept like sign-in codes (the per-address limits and the daily wrong-code
          // brake read the last day), then deleted once both the code and the proof ended.
          contactVerificationsDeleted: await repos.contactVerifications.deleteExpiredBefore(
            new Date(clock.now().getTime() - OTP_RETENTION_HOURS * 3_600_000),
          ),
        };
    return {
      cutoff: cutoff.toISOString(),
      dryRun: opts.dryRun,
      count: purged.length,
      leadIds: purged,
      deferredLeadIds: deferred,
      analytics,
      accounts,
    };
  }
}
