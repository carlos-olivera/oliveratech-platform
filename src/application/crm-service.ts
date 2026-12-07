import { DomainError, notFound } from '../domain/errors.js';
import type {
  BoardTask,
  CaseCategory,
  CaseStatus,
  Channel,
  ConsentPurpose,
  Lead,
  LeadStage,
  SupportCase,
  Thread,
} from '../domain/model.js';
import { analyticsOf, type AppContext, createBoardTask } from './context.js';

const MONEY_OR_LEGAL: readonly CaseCategory[] = ['billing', 'refund_request', 'legal'];

export class CrmService {
  constructor(private readonly ctx: AppContext) {}

  async upsertLead(input: {
    leadId?: string;
    channel: Channel;
    handle?: string | null;
    displayName?: string | null;
    locale?: string;
  }): Promise<{ lead: Lead; created: boolean }> {
    const { repos, clock, ids } = this.ctx;
    const now = clock.now();
    let existing: Lead | null = null;
    if (input.leadId) {
      existing = await repos.leads.get(input.leadId);
      if (!existing) throw notFound('Lead', input.leadId);
    } else if (input.handle) {
      existing = await repos.leads.findByContact(input.channel, input.handle);
    }
    if (existing) {
      await repos.leads.update(existing.id, {
        ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
        ...(input.locale ? { locale: input.locale } : {}),
        ...(input.handle && !existing.contactHandle ? { contactHandle: input.handle } : {}),
        lastActivityAt: now,
      });
      return { lead: (await repos.leads.get(existing.id)) as Lead, created: false };
    }
    const lead: Lead = {
      id: ids.next('lead'),
      displayName: input.displayName ?? null,
      contactChannel: input.channel,
      contactHandle: input.handle ?? null,
      stage: 'new',
      locale: input.locale ?? this.ctx.rules.defaultLocale,
      createdAt: now,
      lastActivityAt: now,
    };
    await repos.leads.insert(lead);
    analyticsOf(this.ctx).emit('lead_created', lead.id, { channel: lead.contactChannel });
    return { lead, created: true };
  }

  async requireLead(id: string): Promise<Lead> {
    const lead = await this.ctx.repos.leads.get(id);
    if (!lead) throw notFound('Lead', id);
    return lead;
  }

  async recordConsent(input: {
    leadId: string;
    purpose: ConsentPurpose;
    granted: boolean;
    source: string;
    evidenceRef?: string | null;
    recordedBy: string;
    /** True when the caller is a trusted channel bridge (e.g. a web form / opt-in keyword handler). */
    trustedChannel: boolean;
  }) {
    await this.requireLead(input.leadId);
    // An LLM agent cannot create consent out of thin air: a grant must cite a verified inbound
    // message from the customer (logged by the channel bridge). Withdrawals are always accepted.
    if (input.granted && !input.trustedChannel) {
      const evidence = input.evidenceRef
        ? (await this.ctx.repos.interactions.listForLead(input.leadId)).find(
            (i) => i.id === input.evidenceRef,
          )
        : undefined;
      if (!evidence || evidence.direction !== 'inbound' || evidence.verified !== true) {
        throw new DomainError(
          'forbidden',
          'Consent grants require evidence_ref = id of a verified inbound customer message (channel bridge)',
        );
      }
      // The evidence must be fresh and newer than the latest decision for this purpose, so an old
      // message (e.g. from before an opt-out) cannot be replayed to override a withdrawal.
      const now = this.ctx.clock.now();
      const latest = (await this.ctx.repos.consents.listForLead(input.leadId))
        .filter((c) => c.purpose === input.purpose)
        .reduce<Date | null>((m, c) => (!m || c.recordedAt > m ? c.recordedAt : m), null);
      const windowMs = this.ctx.rules.replyWindowHours * 3_600_000;
      if (now.getTime() - evidence.at.getTime() > windowMs || (latest && evidence.at <= latest)) {
        throw new DomainError(
          'forbidden',
          'Consent evidence must be a recent verified message sent after the latest consent decision',
        );
      }
    }
    const consent = {
      id: this.ctx.ids.next('cns'),
      leadId: input.leadId,
      purpose: input.purpose,
      granted: input.granted,
      source: input.source,
      evidenceRef: input.evidenceRef ?? null,
      recordedBy: input.recordedBy,
      recordedAt: this.ctx.clock.now(),
    };
    await this.ctx.repos.consents.insert(consent);
    return consent;
  }

  /** Latest consent decision per purpose wins. */
  async hasConsent(leadId: string, purpose: ConsentPurpose): Promise<boolean> {
    const all = await this.ctx.repos.consents.listForLead(leadId);
    const latest = all
      .filter((c) => c.purpose === purpose)
      .sort((a, b) => b.recordedAt.getTime() - a.recordedAt.getTime())[0];
    return latest?.granted ?? false;
  }

  async moveLeadStage(leadId: string, stage: LeadStage) {
    await this.requireLead(leadId);
    await this.ctx.repos.leads.update(leadId, { stage, lastActivityAt: this.ctx.clock.now() });
    return { leadId, stage };
  }

  async logInteraction(input: {
    leadId: string;
    threadId?: string | null;
    channel: Channel;
    direction: 'inbound' | 'outbound' | 'internal_note';
    summary: string;
    agentId: string;
    /** True when the caller is a trusted channel bridge; only then is an inbound message verified. */
    trustedChannel: boolean;
  }): Promise<{ threadId: string; interactionId: string; verified: boolean }> {
    const { repos, clock, ids } = this.ctx;
    await this.requireLead(input.leadId);
    const now = clock.now();
    // Customer-initiated threads and reply windows can only be opened by verified inbound messages;
    // an LLM agent logging "inbound" text cannot unlock auto-send.
    const verifiedInbound = input.direction === 'inbound' && input.trustedChannel;
    let thread: Thread | null;
    if (input.threadId) {
      thread = await repos.threads.get(input.threadId);
      if (!thread || thread.leadId !== input.leadId) throw notFound('Thread', input.threadId);
    } else {
      thread = {
        id: ids.next('thr'),
        leadId: input.leadId,
        channel: input.channel,
        // A thread is customer-initiated only if its first logged message is a verified inbound one.
        initiatedBy: verifiedInbound ? 'customer' : 'business',
        lastInboundAt: null,
        createdAt: now,
      };
      await repos.threads.insert(thread);
    }
    if (verifiedInbound) await repos.threads.touchInbound(thread.id, now);
    const interactionId = ids.next('int');
    await repos.interactions.insert({
      id: interactionId,
      threadId: thread.id,
      leadId: input.leadId,
      direction: input.direction,
      summary: input.summary,
      agentId: input.agentId,
      at: now,
      verified: verifiedInbound,
    });
    await repos.leads.update(input.leadId, { lastActivityAt: now });
    return { threadId: thread.id, interactionId, verified: verifiedInbound };
  }

  async scheduleFollowUp(input: { leadId: string; dueAt: Date; reason: string; createdBy: string }) {
    await this.requireLead(input.leadId);
    const now = this.ctx.clock.now();
    if (input.dueAt.getTime() < now.getTime())
      throw new DomainError('invalid_input', 'dueAt must be in the future');
    const f = {
      id: this.ctx.ids.next('fup'),
      leadId: input.leadId,
      dueAt: input.dueAt,
      reason: input.reason,
      status: 'pending' as const,
      createdBy: input.createdBy,
      createdAt: now,
    };
    await this.ctx.repos.followUps.insert(f);
    return f;
  }

  async openCase(input: {
    leadId: string;
    orderId?: string | null;
    category: CaseCategory;
    summary: string;
    createdBy: string;
  }): Promise<SupportCase> {
    await this.requireLead(input.leadId);
    if (input.orderId) {
      const o = await this.ctx.repos.orders.get(input.orderId);
      if (!o || o.leadId !== input.leadId) throw notFound('Order', input.orderId);
    }
    const now = this.ctx.clock.now();
    const c: SupportCase = {
      id: this.ctx.ids.next('case'),
      leadId: input.leadId,
      orderId: input.orderId ?? null,
      category: input.category,
      status: 'open',
      summary: input.summary,
      involvesMoneyOrLegal: MONEY_OR_LEGAL.includes(input.category),
      createdBy: input.createdBy,
      createdAt: now,
      updatedAt: now,
    };
    await this.ctx.repos.cases.insert(c);
    // Refund requests and legal matters always reach humans: agents cannot refund or settle disputes.
    if (c.involvesMoneyOrLegal) {
      await createBoardTask(this.ctx.repos, this.ctx, {
        kind: 'escalation',
        reason: `case_${c.category}`,
        orderId: c.orderId,
        leadId: c.leadId,
        refs: { caseId: c.id },
        createdBy: input.createdBy,
      });
    }
    return c;
  }

  async updateCase(input: {
    caseId: string;
    status?: CaseStatus;
    note?: string;
    agentId: string;
    /** Board CLI only. Agents can never close billing/refund/legal cases. */
    byBoard?: boolean;
  }) {
    const c = await this.ctx.repos.cases.get(input.caseId);
    if (!c) throw notFound('Case', input.caseId);
    if (input.status === 'resolved' && c.involvesMoneyOrLegal && !input.byBoard) {
      // Resolving would lift the "money/legal → draft_for_approval" send-policy guard.
      throw new DomainError('forbidden', 'Billing, refund and legal cases can only be resolved by the board');
    }
    if (input.status === 'resolved' && c.category === 'account_change' && !input.byBoard) {
      // Account changes are performed by humans; an agent closing the case could hide the request.
      throw new DomainError('forbidden', 'Account change requests can only be resolved by the board');
    }
    const now = this.ctx.clock.now();
    await this.ctx.repos.cases.update(c.id, {
      ...(input.status ? { status: input.status } : {}),
      ...(input.note ? { summary: `${c.summary}\n[${now.toISOString()}] ${input.note}`.slice(-4000) } : {}),
      updatedAt: now,
    });
    if (input.status === 'escalated') {
      await createBoardTask(this.ctx.repos, this.ctx, {
        kind: 'escalation',
        reason: 'case_escalated',
        orderId: c.orderId,
        leadId: c.leadId,
        refs: { caseId: c.id },
        createdBy: input.agentId,
      });
    }
    return { caseId: c.id, status: input.status ?? c.status };
  }

  async escalate(input: {
    reason: string;
    leadId?: string | null;
    orderId?: string | null;
    caseId?: string | null;
    agentId: string;
  }): Promise<BoardTask> {
    if (input.leadId) await this.requireLead(input.leadId);
    const order = input.orderId ? await this.ctx.repos.orders.get(input.orderId) : null;
    if (input.orderId && !order) throw notFound('Order', input.orderId);
    if (order && input.leadId && order.leadId !== input.leadId) throw notFound('Order', input.orderId ?? '');
    const supportCase = input.caseId ? await this.ctx.repos.cases.get(input.caseId) : null;
    if (input.caseId && !supportCase) throw notFound('Case', input.caseId);
    // The case must belong to the same lead (and order, if both are given).
    if (supportCase) {
      const leadOk = !input.leadId || supportCase.leadId === input.leadId;
      const orderLeadOk = !order || supportCase.leadId === order.leadId;
      const orderOk = !order || !supportCase.orderId || supportCase.orderId === order.id;
      if (!leadOk || !orderLeadOk || !orderOk) throw notFound('Case', input.caseId ?? '');
    }
    return createBoardTask(this.ctx.repos, this.ctx, {
      kind: 'escalation',
      reason: input.reason,
      // Always link the lead (derived from the order or case if needed) so erasure can find the task.
      leadId: input.leadId ?? order?.leadId ?? supportCase?.leadId ?? null,
      orderId: input.orderId ?? supportCase?.orderId ?? null,
      refs: input.caseId ? { caseId: input.caseId } : {},
      createdBy: input.agentId,
    });
  }
}
