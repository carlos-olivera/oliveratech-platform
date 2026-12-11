import { randomBytes } from 'node:crypto';
import { DomainError, notFound } from '../domain/errors.js';
import type { AgentIdentity, AgentRole, HandoffLink, HandoffReason, Interaction } from '../domain/model.js';
import { RateLimiter } from '../domain/rate-limit.js';
import {
  HANDOFF_INVALID_MESSAGE,
  HANDOFF_MAX_LINKS_PER_THREAD_PER_DAY,
  HANDOFF_TOKEN_RE,
  handoffOpenBucket,
  hashHandoffToken,
  WEB_CID_RE,
  WEB_RECENT_ORDER_MS,
  WEB_RESUME_MAX_PER_LEAD_PER_DAY,
  WEB_RESUME_TTL_MINUTES,
} from '../domain/web-agent.js';
import { redactString } from '../observability/logger.js';
import { customerAgentContext } from './account-views.js';
import { accountsOf, analyticsOf, type AppContext, webSettingsOf } from './context.js';

const DAY_MS = 86_400_000;
/** Messages of the WhatsApp thread included in the summary, and the per-message length cap. */
export const HANDOFF_SUMMARY_MESSAGES = 10;
export const HANDOFF_SUMMARY_TEXT_MAX = 300;
/** Roles whose MCP calls (with an X-Correlation-Id) link a web conversation to a lead. */
export const WEB_LINK_ROLES: readonly AgentRole[] = ['web_attention', 'attention'];
const CORRELATION_RE = WEB_CID_RE;
/** The per-agent failure brake is this many times looser than the per-conversation one. */
export const AGENT_FAILURE_FACTOR = 30;
/** Upper bound on what resume_handoff accepts as input; the format itself is checked by the service. */
export const HANDOFF_TOKEN_INPUT_MAX = 200;
/** Customer-scoped links ("Mi cuenta" → web agent) per customer per rolling 24 h. */
export const ACCOUNT_HANDOFF_MAX_PER_DAY = 10;
/** `created_by` of web resume links (minted by code from the public endpoint, never by an agent). */
export const WEB_RESUME_ACTOR = 'system:web-resume';

export type WebResumeResult =
  { status: 'none' } | { status: 'ok'; token: string; expires_in_seconds: number };

/** 32 random bytes, base64url (43 chars). Never stored, logged, audited or sent to analytics. */
export function generateHandoffToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Any URL carrying a handoff token (`?h=` / `&h=`), e.g. an earlier link we sent in the thread. */
const HANDOFF_URL_RE = /\bhttps?:\/\/\S*[?&]h=[A-Za-z0-9_-]{20,}\S*/gi;

/** Customer/outbound text for the summary: handoff links removed, logger redaction, ≤ 300 chars. */
export function summarizeText(text: string): string {
  const s = redactString(text.replace(HANDOFF_URL_RE, '[enlace]').replace(/\s+/g, ' ').trim());
  return s.length > HANDOFF_SUMMARY_TEXT_MAX ? `${s.slice(0, HANDOFF_SUMMARY_TEXT_MAX - 1)}…` : s;
}

/**
 * WhatsApp → web handoff. The WhatsApp agent issues a single-use link (24 h by default) for an
 * existing WhatsApp thread; the web agent redeems it once to continue the conversation with context.
 * Only sha256(token) is stored. Every invalid, expired, used or revoked token yields the same
 * `not_found` error. Failed attempts are rate limited per web conversation (the client's correlation
 * id, so one visitor cannot block everyone sharing the web identity) plus a much looser per-agent
 * brake (×`AGENT_FAILURE_FACTOR`) against mass guessing across conversations.
 */
export class HandoffService {
  private readonly failures: RateLimiter;
  private readonly agentFailures: RateLimiter;

  constructor(private readonly ctx: AppContext) {
    const perMinute = webSettingsOf(ctx).resumeFailuresPerMinute;
    this.failures = new RateLimiter(perMinute, ctx.clock);
    this.agentFailures = new RateLimiter(perMinute * AGENT_FAILURE_FACTOR, ctx.clock);
  }

  async createLink(input: { threadId: string; reason: HandoffReason; agentId: string }) {
    const { clock, ids } = this.ctx;
    const settings = webSettingsOf(this.ctx);
    const token = generateHandoffToken();
    const now = clock.now();
    const link: HandoffLink = await this.ctx.tx.run(async (tx) => {
      const thread = await tx.threads.get(input.threadId);
      if (!thread || thread.channel !== 'whatsapp') throw notFound('WhatsApp thread', input.threadId);
      // Locking the lead serializes concurrent link creation for its threads (count → revoke → insert),
      // so "one open link" and "5 per 24 h" hold under races, and orders us with erasure.
      const lead = await tx.leads.lockForUpdate(thread.leadId);
      if (!lead || lead.erasedAt) throw notFound('WhatsApp thread', input.threadId);
      const recent = await tx.handoffs.countCreatedForThreadSince(
        thread.id,
        new Date(now.getTime() - DAY_MS),
      );
      if (recent >= HANDOFF_MAX_LINKS_PER_THREAD_PER_DAY) {
        throw new DomainError(
          'rate_limited',
          `At most ${HANDOFF_MAX_LINKS_PER_THREAD_PER_DAY} handoff links per conversation in 24 h`,
        );
      }
      // A new link supersedes any earlier unused one of the same conversation.
      await tx.handoffs.revokeOpenForThread(thread.id, now);
      const h: HandoffLink = {
        id: ids.next('hof'),
        tokenHash: hashHandoffToken(token),
        leadId: lead.id,
        threadId: thread.id,
        reason: input.reason,
        createdBy: input.agentId,
        createdAt: now,
        expiresAt: new Date(now.getTime() + settings.handoffTtlHours * 3_600_000),
        consumedAt: null,
        consumedBy: null,
        revokedAt: null,
      };
      await tx.handoffs.insert(h);
      return h;
    });
    analyticsOf(this.ctx).emit('handoff_link_sent', link.leadId, {
      reason: link.reason,
      source_channel: 'whatsapp',
    });
    this.ctx.logger.info('handoff link issued', { handoffId: link.id, leadId: link.leadId });
    return {
      handoff_id: link.id,
      url: `${settings.publicWebBaseUrl}/?h=${token}`,
      expires_at: link.expiresAt.toISOString(),
    };
  }

  /**
   * Customer-scoped link minted by the "Mi cuenta" portal for a signed-in customer (never by an agent).
   * Short-lived (ACCOUNT_HANDOFF_TTL_MINUTES), single use; a new link revokes the previous unused one.
   */
  async createCustomerLink(input: { customerId: string; createdBy: string }) {
    const { clock, ids } = this.ctx;
    const settings = webSettingsOf(this.ctx);
    const ttlMinutes = accountsOf(this.ctx).handoffTtlMinutes;
    const token = generateHandoffToken();
    const now = clock.now();
    const link: HandoffLink = await this.ctx.tx.run(async (tx) => {
      const customer = await tx.customers.lockForUpdate(input.customerId);
      if (!customer || customer.erasedAt || customer.status === 'closed')
        throw notFound('Customer', input.customerId);
      const lead = await tx.leads.get(customer.leadId);
      if (!lead || lead.erasedAt) throw notFound('Customer', input.customerId);
      const recent = await tx.handoffs.countCreatedForCustomerSince(
        customer.id,
        new Date(now.getTime() - DAY_MS),
      );
      if (recent >= ACCOUNT_HANDOFF_MAX_PER_DAY) {
        throw new DomainError('rate_limited', 'Too many assistant links today; try again later');
      }
      await tx.handoffs.revokeOpenForCustomer(customer.id, now);
      const h: HandoffLink = {
        id: ids.next('hof'),
        tokenHash: hashHandoffToken(token),
        leadId: lead.id,
        threadId: null,
        customerId: customer.id,
        reason: 'account',
        createdBy: input.createdBy,
        createdAt: now,
        expiresAt: new Date(now.getTime() + ttlMinutes * 60_000),
        consumedAt: null,
        consumedBy: null,
        revokedAt: null,
      };
      await tx.handoffs.insert(h);
      return h;
    });
    analyticsOf(this.ctx).emit('handoff_link_sent', link.leadId, {
      reason: 'account',
      source_channel: 'account',
    });
    this.ctx.logger.info('customer handoff link issued', {
      handoffId: link.id,
      customerId: input.customerId,
    });
    return { handoffId: link.id, url: `${settings.publicWebBaseUrl}/?h=${token}`, expiresAt: link.expiresAt };
  }

  /**
   * Web resume (POST /public/web-agent/resume): the website asks for a single-use token for a conversation id
   * of the same browser whose chat closed. Minted only when the cid is linked to a live lead with an order
   * created in the last 24 h that is not cancelled/expired; the website passes it as `handoff_token` and the
   * web agent redeems it with resume_handoff. Anything else (unknown cid, erased lead, no such order, daily
   * limit reached) is the same `{status:'none'}`. The token is returned once and never stored or logged.
   */
  async createWebResumeLink(cid: string): Promise<WebResumeResult> {
    if (!WEB_CID_RE.test(cid)) return { status: 'none' };
    const { clock, ids } = this.ctx;
    const token = generateHandoffToken();
    const now = clock.now();
    const link = await this.ctx.tx.run(async (tx) => {
      const prior = await tx.webConversations.getLink(cid);
      if (!prior) return null;
      // Locked: serializes count → revoke → insert for the lead, and orders us with erasure.
      const lead = await tx.leads.lockForUpdate(prior.leadId);
      if (!lead || lead.erasedAt) return null;
      const since = now.getTime() - WEB_RECENT_ORDER_MS;
      const resumable = (await tx.orders.listForLead(lead.id)).some(
        (o) => o.createdAt.getTime() > since && o.state !== 'cancelled' && o.state !== 'expired',
      );
      if (!resumable) return null;
      const recent = await tx.handoffs.countCreatedForLeadSince(
        lead.id,
        'web_resume',
        new Date(now.getTime() - DAY_MS),
      );
      if (recent >= WEB_RESUME_MAX_PER_LEAD_PER_DAY) return null;
      await tx.handoffs.revokeOpenForLead(lead.id, 'web_resume', now);
      const h: HandoffLink = {
        id: ids.next('hof'),
        tokenHash: hashHandoffToken(token),
        leadId: lead.id,
        threadId: null,
        customerId: null,
        reason: 'web_resume',
        createdBy: WEB_RESUME_ACTOR,
        createdAt: now,
        expiresAt: new Date(now.getTime() + WEB_RESUME_TTL_MINUTES * 60_000),
        consumedAt: null,
        consumedBy: null,
        revokedAt: null,
      };
      await tx.handoffs.insert(h);
      return h;
    });
    if (!link) return { status: 'none' };
    this.ctx.logger.info('web resume link issued', { handoffId: link.id, leadId: link.leadId });
    return { status: 'ok', token, expires_in_seconds: WEB_RESUME_TTL_MINUTES * 60 };
  }

  async resume(input: { token: string; identity: AgentIdentity; clientCorrelationId: string | null }) {
    const { repos, clock } = this.ctx;
    const agentId = input.identity.agentId;
    const cid =
      input.clientCorrelationId && CORRELATION_RE.test(input.clientCorrelationId)
        ? input.clientCorrelationId
        : null;
    const key = cid ? `${agentId}|${cid}` : agentId;
    if (!this.failures.peek(key) || !this.agentFailures.peek(agentId)) {
      throw new DomainError('rate_limited', 'Too many invalid handoff links; slow down');
    }
    const fail = () => {
      this.failures.take(key);
      this.agentFailures.take(agentId);
      this.ctx.logger.warn('handoff resume refused', { agentId });
      return new DomainError('not_found', HANDOFF_INVALID_MESSAGE);
    };
    if (!HANDOFF_TOKEN_RE.test(input.token)) throw fail();
    const now = clock.now();
    const link = await repos.handoffs.consume(hashHandoffToken(input.token), agentId, now);
    if (!link) throw fail();
    const lead = await repos.leads.get(link.leadId);
    if (!lead || lead.erasedAt) throw fail();

    if (link.customerId) {
      // Customer-scoped ("Mi cuenta"): binds this web conversation to the customer; the agent's customer
      // tools then act on this customer only.
      const customer = await repos.customers.get(link.customerId);
      if (!customer || customer.erasedAt || customer.status === 'closed') throw fail();
      if (input.identity.role !== 'web_attention') throw fail();
      // A conversation already bound to another customer is never rebound (and never told otherwise).
      const prior = cid ? await repos.webConversations.getLink(cid) : null;
      if (prior?.customerId && prior.customerId !== customer.id) throw fail();
      await this.linkConversation(input.identity, input.clientCorrelationId, lead.id, link.id, customer.id);
      const bound = cid ? (await repos.webConversations.getLink(cid))?.customerId === customer.id : false;
      analyticsOf(this.ctx).emit('handoff_link_opened', lead.id, {
        reason: link.reason,
        minutes_since_sent: handoffOpenBucket((now.getTime() - link.createdAt.getTime()) / 60_000),
      });
      this.ctx.logger.info('customer handoff link redeemed', { handoffId: link.id, customerId: customer.id });
      return {
        status: 'ok' as const,
        lead_id: lead.id,
        display_name: lead.displayName,
        locale: lead.locale,
        source_channel: 'account' as const,
        handoff_reason: link.reason,
        expires_at: link.expiresAt.toISOString(),
        customer_scope_bound: bound,
        customer: await customerAgentContext(repos, customer, now),
        summary: {
          messages: [],
          open_cases: (await repos.cases.listOpenForLead(lead.id)).map((c) => ({
            case_id: c.id,
            category: c.category,
            status: c.status,
          })),
          order_ids: (await repos.orders.listForLead(lead.id)).map((o) => o.id),
        },
      };
    }
    if (link.reason === 'web_resume') {
      // Same browser, chat closed: continues the lead's recent purchase. Web agent only; no thread messages.
      if (input.identity.role !== 'web_attention') throw fail();
      await this.linkConversation(input.identity, input.clientCorrelationId, lead.id, link.id);
      analyticsOf(this.ctx).emit('handoff_link_opened', lead.id, {
        reason: link.reason,
        minutes_since_sent: handoffOpenBucket((now.getTime() - link.createdAt.getTime()) / 60_000),
      });
      this.ctx.logger.info('web resume link redeemed', { handoffId: link.id, leadId: lead.id });
      return {
        status: 'ok' as const,
        lead_id: lead.id,
        display_name: lead.displayName,
        locale: lead.locale,
        source_channel: 'web' as const,
        handoff_reason: link.reason,
        expires_at: link.expiresAt.toISOString(),
        summary: {
          messages: [],
          open_cases: (await repos.cases.listOpenForLead(lead.id)).map((c) => ({
            case_id: c.id,
            category: c.category,
            status: c.status,
          })),
          order_ids: (await repos.orders.listForLead(lead.id)).map((o) => o.id),
        },
      };
    }
    if (!link.threadId) throw fail();
    const threadId = link.threadId;

    const summary = {
      messages: await this.threadSummary(threadId, link.leadId),
      // Cases and orders are only ever returned through a valid token.
      open_cases: (await repos.cases.listOpenForLead(lead.id)).map((c) => ({
        case_id: c.id,
        category: c.category,
        status: c.status,
      })),
      order_ids: (await repos.orders.listForLead(lead.id)).map((o) => o.id),
    };
    await this.linkConversation(input.identity, input.clientCorrelationId, lead.id, link.id);
    analyticsOf(this.ctx).emit('handoff_link_opened', lead.id, {
      reason: link.reason,
      minutes_since_sent: handoffOpenBucket((now.getTime() - link.createdAt.getTime()) / 60_000),
    });
    this.ctx.logger.info('handoff link redeemed', { handoffId: link.id, leadId: lead.id });
    return {
      status: 'ok' as const,
      lead_id: lead.id,
      display_name: lead.displayName,
      locale: lead.locale,
      source_channel: 'whatsapp' as const,
      handoff_reason: link.reason,
      expires_at: link.expiresAt.toISOString(),
      summary,
    };
  }

  /** Last text messages of the WhatsApp thread (oldest first), redacted; non-text as `[type]`. */
  private async threadSummary(threadId: string, leadId: string) {
    const { repos } = this.ctx;
    const interactions = (await repos.interactions.listForLead(leadId)).filter(
      (i: Interaction) => i.threadId === threadId && i.direction !== 'internal_note',
    );
    const waRecords = await repos.whatsappMessages.listForThread(threadId, 50);
    const outboundWa = waRecords.filter((r) => r.direction === 'outbound');
    const items: Array<{ direction: 'inbound' | 'outbound'; text: string; at: Date }> = [];
    for (const i of interactions) {
      if (i.direction === 'inbound') {
        const m = /^\[whatsapp:([a-z_]{1,40})\]$/.exec(i.summary);
        items.push({ direction: 'inbound', text: m ? `[${m[1]}]` : summarizeText(i.summary), at: i.at });
      } else if (outboundWa.length === 0) {
        // No channel records (channel disabled / logged by an agent): only the kind of message.
        items.push({
          direction: 'outbound',
          text: i.summary.startsWith('template:') ? `[${i.summary}]` : '[mensaje]',
          at: i.at,
        });
      }
    }
    for (const r of outboundWa) {
      const msg = r.outboxId ? await repos.outbox.get(r.outboxId) : null;
      const text = r.templateName
        ? `[template:${r.templateName}]`
        : msg
          ? summarizeText(msg.body)
          : '[mensaje]';
      items.push({ direction: 'outbound', text, at: r.at });
    }
    return items
      .sort((a, b) => a.at.getTime() - b.at.getTime())
      .slice(-HANDOFF_SUMMARY_MESSAGES)
      .map((m) => ({ direction: m.direction, text: m.text, at: m.at.toISOString() }));
  }

  /**
   * Records which lead a web-agent conversation was about, keyed by the client's X-Correlation-Id
   * (ElevenLabs sends its conversation id). Only for web roles; best-effort, never fails the call.
   */
  async linkConversation(
    identity: AgentIdentity,
    clientCorrelationId: string | null,
    leadId: string,
    handoffId: string | null = null,
    customerId: string | null = null,
  ): Promise<void> {
    if (!clientCorrelationId || !CORRELATION_RE.test(clientCorrelationId)) return;
    if (!WEB_LINK_ROLES.includes(identity.role)) return;
    try {
      await this.ctx.repos.webConversations.upsertLink({
        correlationId: clientCorrelationId,
        leadId,
        handoffId,
        customerId,
        firstSeenAt: this.ctx.clock.now(),
      });
    } catch (err) {
      this.ctx.logger.warn('web conversation link failed', { leadId, err });
    }
  }
}
