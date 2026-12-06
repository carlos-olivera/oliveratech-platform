import { createHash } from 'node:crypto';
import { DomainError, isDomainError, notFound } from '../domain/errors.js';
import type {
  ChannelWorkItem,
  Lead,
  Thread,
  WhatsAppEventRecord,
  WhatsAppMessageRecord,
} from '../domain/model.js';
import {
  classifyInbound,
  isServiceWindowOpen,
  serviceWindowExpiresAt,
  shouldApplyStatus,
  UNSUPPORTED_INBOUND_REPLY,
  UNSUPPORTED_REPLY_THROTTLE_MINUTES,
} from '../domain/whatsapp.js';
import type { WhatsAppBatch, WhatsAppInboundMessage, WhatsAppStatusUpdate } from '../ports/whatsapp.js';
import type { Repos } from '../ports/repositories.js';
import { type AppContext, createBoardTask } from './context.js';
import type { MessagingService } from './messaging-service.js';
import { type WhatsAppChannel, WHATSAPP_PURPOSE_UNSUPPORTED_NOTICE } from './whatsapp-outbound.js';

/** Identity recorded on everything the deterministic bridge writes (not an LLM agent). */
export const CHANNEL_GATEWAY_ACTOR = 'system:channel-gateway';
const MAX_ATTEMPTS = 5;

export type WhatsAppIngestResult =
  { status: 200; duplicate: boolean } | { status: 400 | 401; reason: string };

interface StoredBatch {
  phoneNumberId: string;
  messages: Array<Omit<WhatsAppInboundMessage, 'at'> & { at: string }>;
  statuses: Array<Omit<WhatsAppStatusUpdate, 'at'> & { at: string }>;
}

function reviveBatches(data: Record<string, unknown> | null): WhatsAppBatch[] {
  const batches = (data?.batches ?? []) as StoredBatch[];
  return batches.map((b) => ({
    phoneNumberId: b.phoneNumberId,
    messages: b.messages.map((m) => ({ ...m, at: new Date(m.at) })),
    statuses: b.statuses.map((s) => ({ ...s, at: new Date(s.at) })),
  }));
}

/**
 * channel_gateway — deterministic WhatsApp bridge (code, no AI).
 *
 * `ingest` runs inside the HTTP request: verify X-Hub-Signature-256 over the raw bytes, parse and
 * minimize, persist the verified event (dedupe by body hash), and return. `processPending` runs
 * asynchronously: per inbound message (dedupe by wamid) it creates/associates the lead by WhatsApp id,
 * records a verified inbound interaction, opens/refreshes the 24 h window from the message timestamp
 * and enqueues a work item for the attention agent; status webhooks update outbound delivery records.
 *
 * Nothing here reads message content as instructions, and nothing here can mark anything paid:
 * payment confirmation comes only from the verified payment-provider webhook.
 */
export class ChannelGatewayService {
  private draining: Promise<number> | null = null;

  constructor(
    private readonly ctx: AppContext,
    private readonly wa: WhatsAppChannel,
    private readonly messaging: MessagingService,
  ) {}

  verifySubscription(mode: string | null, token: string | null): boolean {
    return this.wa.verifier.verifySubscription(mode, token);
  }

  async ingest(req: {
    rawBody: Buffer;
    signature: string | string[] | undefined;
    receivedAt: Date;
  }): Promise<WhatsAppIngestResult> {
    const v = this.wa.verifier.verifySignature(req.rawBody, req.signature);
    if (!v.ok) {
      this.ctx.logger.warn('whatsapp webhook rejected', { reason: v.reason });
      return { status: 401, reason: v.reason };
    }
    let payload: unknown;
    try {
      payload = JSON.parse(req.rawBody.toString('utf8'));
    } catch {
      return { status: 400, reason: 'invalid_json' };
    }
    const batches = this.wa.verifier.parse(payload);
    if (!batches.some((b) => b.messages.length > 0 || b.statuses.length > 0)) {
      return { status: 200, duplicate: false }; // nothing we handle (other fields/objects)
    }
    const inserted = await this.ctx.repos.whatsappEvents.insertIfNew({
      id: this.ctx.ids.next('wev'),
      eventKey: createHash('sha256').update(req.rawBody).digest('hex'),
      // Dates serialize to ISO strings; revived on processing.
      data: JSON.parse(JSON.stringify({ batches })) as Record<string, unknown>,
      receivedAt: req.receivedAt,
      status: 'pending',
      attempts: 0,
      outcome: null,
      processedAt: null,
    });
    if (!inserted) this.ctx.logger.info('duplicate whatsapp webhook delivery ignored');
    return { status: 200, duplicate: !inserted };
  }

  /** Signals the in-process worker. Errors are logged; events stay pending for the next drain. */
  kick(): void {
    void this.processPending().catch((err: unknown) =>
      this.ctx.logger.error('whatsapp event drain failed', { err }),
    );
  }

  processPending(): Promise<number> {
    if (!this.draining) {
      this.draining = this.drain().finally(() => {
        this.draining = null;
      });
    }
    return this.draining;
  }

  private async drain(): Promise<number> {
    let processed = 0;
    const skipped = new Set<string>();
    for (;;) {
      const batch = (await this.ctx.repos.whatsappEvents.listPending(25)).filter((e) => !skipped.has(e.id));
      if (batch.length === 0) return processed;
      for (const ev of batch) {
        let notices: Array<{ leadId: string; threadId: string }> | null;
        try {
          notices = await this.ctx.tx.run(async (tx) => {
            if (!(await tx.whatsappEvents.claim(ev.id))) return null;
            const r = await this.processEvent(tx, ev);
            await tx.whatsappEvents.markDone(ev.id, 'processed', r.outcome, this.ctx.clock.now());
            return r.notices;
          });
        } catch (err) {
          skipped.add(ev.id);
          await this.onFailure(ev, err);
          continue;
        }
        if (!notices) {
          skipped.add(ev.id);
          continue;
        }
        processed++;
        for (const n of notices) await this.sendUnsupportedNotice(n.leadId, n.threadId);
      }
    }
  }

  private async onFailure(ev: WhatsAppEventRecord, err: unknown) {
    const { repos, logger, clock } = this.ctx;
    logger.error('whatsapp event processing failed', { eventRecordId: ev.id, err });
    const code = isDomainError(err) ? err.code : 'processing_error';
    if (ev.attempts + 1 < MAX_ATTEMPTS) {
      await repos.whatsappEvents.recordAttempt(ev.id, code);
      return;
    }
    await repos.whatsappEvents.markDone(ev.id, 'failed', code, clock.now());
    await createBoardTask(repos, this.ctx, {
      kind: 'channel_alert',
      reason: 'whatsapp_event_processing_failed',
      refs: { eventRecordId: ev.id },
      createdBy: CHANNEL_GATEWAY_ACTOR,
    });
  }

  private async processEvent(tx: Repos, ev: WhatsAppEventRecord) {
    const notices: Array<{ leadId: string; threadId: string }> = [];
    let inbound = 0;
    let statuses = 0;
    let foreign = 0;
    for (const b of reviveBatches(ev.data)) {
      // Only our own business number: a payload for another number is ignored (defense in depth).
      if (b.phoneNumberId !== this.wa.settings.phoneNumberId) {
        foreign++;
        continue;
      }
      for (const m of b.messages) {
        const r = await this.processInbound(tx, m);
        if (!r) continue;
        inbound++;
        if (r.handling === 'unsupported' && !notices.some((n) => n.threadId === r.threadId))
          notices.push({ leadId: r.leadId, threadId: r.threadId });
      }
      for (const s of b.statuses) if (await this.processStatus(tx, s)) statuses++;
    }
    if (foreign)
      this.ctx.logger.warn('whatsapp batch for another phone number id ignored', { count: foreign });
    return { notices, outcome: `inbound=${inbound},statuses=${statuses},foreign=${foreign}` };
  }

  private async findOrCreateLead(tx: Repos, waId: string, now: Date): Promise<Lead> {
    // Stored as E.164 (`+` + digits) like other phone handles; PII, never logged.
    const handle = `+${waId}`;
    const existing = await tx.leads.findByContact('whatsapp', handle);
    if (existing) {
      await tx.leads.update(existing.id, { lastActivityAt: now });
      return existing;
    }
    const lead: Lead = {
      id: this.ctx.ids.next('lead'),
      // Minimal PII: the WhatsApp profile name is not stored.
      displayName: null,
      contactChannel: 'whatsapp',
      contactHandle: handle,
      stage: 'new',
      locale: this.ctx.rules.defaultLocale,
      createdAt: now,
      lastActivityAt: now,
    };
    await tx.leads.insert(lead);
    return lead;
  }

  private async customerThread(tx: Repos, leadId: string, now: Date): Promise<Thread> {
    const threads = (await tx.threads.listForLead(leadId))
      .filter((t) => t.channel === 'whatsapp' && t.initiatedBy === 'customer')
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    if (threads[0]) return threads[0];
    const thread: Thread = {
      id: this.ctx.ids.next('thr'),
      leadId,
      channel: 'whatsapp',
      initiatedBy: 'customer',
      lastInboundAt: null,
      createdAt: now,
    };
    await tx.threads.insert(thread);
    return thread;
  }

  private async processInbound(tx: Repos, m: WhatsAppInboundMessage) {
    if (await tx.whatsappMessages.getByWamid(m.wamid)) return null; // Meta retry / duplicate
    const now = this.ctx.clock.now();
    // The window runs from the customer's send time (never from a future, skewed timestamp).
    const at = m.at.getTime() > now.getTime() ? now : m.at;
    const lead = await this.findOrCreateLead(tx, m.waId, now);
    const thread = await this.customerThread(tx, lead.id, now);
    const handling = classifyInbound(m.type);
    // Reactions/system notices are recorded but do not open the window (conservative: free text sent
    // on a window Meta does not recognize would be rejected).
    if (handling !== 'silent') await tx.threads.touchInbound(thread.id, at);
    await tx.interactions.insert({
      id: this.ctx.ids.next('int'),
      threadId: thread.id,
      leadId: lead.id,
      direction: 'inbound',
      // Customer text is data. Non-text content is not downloaded: only its type is recorded.
      summary: handling === 'text' && m.text ? m.text : `[whatsapp:${m.type}]`,
      agentId: CHANNEL_GATEWAY_ACTOR,
      at,
      verified: true,
    });
    await tx.whatsappMessages.insert({
      id: this.ctx.ids.next('wam'),
      wamid: m.wamid,
      direction: 'inbound',
      leadId: lead.id,
      threadId: thread.id,
      outboxId: null,
      msgType: m.type,
      templateName: null,
      purpose: null,
      status: 'received',
      statusAt: now,
      errorCode: null,
      errorTitle: null,
      pricingCategory: null,
      billable: null,
      at,
      createdAt: now,
    });
    if (handling !== 'silent') {
      const open = await tx.workItems.getOpenForThread(thread.id);
      if (open) await tx.workItems.bump(open.id, m.type, at, now);
      else
        await tx.workItems.insert({
          id: this.ctx.ids.next('wki'),
          channel: 'whatsapp',
          leadId: lead.id,
          threadId: thread.id,
          status: 'open',
          pendingCount: 1,
          lastMessageType: m.type,
          lastInboundAt: at,
          createdAt: now,
          updatedAt: now,
          handledAt: null,
          handledBy: null,
          note: null,
        });
    }
    return { leadId: lead.id, threadId: thread.id, handling };
  }

  private async processStatus(tx: Repos, s: WhatsAppStatusUpdate): Promise<boolean> {
    const rec = await tx.whatsappMessages.getByWamid(s.wamid);
    if (!rec || rec.direction !== 'outbound') return false;
    const current = rec.status === 'received' ? null : rec.status;
    const apply = shouldApplyStatus(current, s.status);
    const firstMarketingBill = s.pricingCategory === 'marketing' && rec.pricingCategory !== 'marketing';
    await tx.whatsappMessages.update(rec.id, {
      ...(apply
        ? { status: s.status, statusAt: s.at, errorCode: s.errorCode, errorTitle: s.errorTitle }
        : {}),
      ...(s.pricingCategory ? { pricingCategory: s.pricingCategory } : {}),
      ...(s.billable !== null ? { billable: s.billable } : {}),
    });
    if (apply && s.status === 'failed') {
      this.ctx.logger.warn('whatsapp message delivery failed', {
        messageId: rec.outboxId ?? rec.id,
        errorCode: s.errorCode,
      });
      await createBoardTask(tx, this.ctx, {
        kind: 'channel_alert',
        reason: 'whatsapp_delivery_failed',
        leadId: rec.leadId,
        refs: { messageId: rec.outboxId ?? rec.id, errorCode: String(s.errorCode ?? '') },
        createdBy: CHANNEL_GATEWAY_ACTOR,
      });
    }
    if (firstMarketingBill) {
      // We never send marketing; Meta recategorized a template. Humans must review it.
      await createBoardTask(tx, this.ctx, {
        kind: 'channel_alert',
        reason: 'whatsapp_message_billed_as_marketing',
        refs: { messageId: rec.outboxId ?? rec.id, template: rec.templateName ?? '' },
        createdBy: CHANNEL_GATEWAY_ACTOR,
      });
    }
    return true;
  }

  /** Fixed reply to non-text inbound messages, through the send policy (auto: reply in the thread). */
  private async sendUnsupportedNotice(leadId: string, threadId: string) {
    try {
      const last = await this.ctx.repos.whatsappMessages.lastWithPurpose(
        threadId,
        WHATSAPP_PURPOSE_UNSUPPORTED_NOTICE,
      );
      const now = this.ctx.clock.now();
      if (last && now.getTime() - last.createdAt.getTime() < UNSUPPORTED_REPLY_THROTTLE_MINUTES * 60_000)
        return;
      await this.messaging.send({
        leadId,
        threadId,
        kind: 'reply',
        templateId: null,
        orderId: null,
        body: UNSUPPORTED_INBOUND_REPLY,
        declaresNewCondition: false,
        agentId: CHANNEL_GATEWAY_ACTOR,
        purpose: WHATSAPP_PURPOSE_UNSUPPORTED_NOTICE,
      });
    } catch (err) {
      this.ctx.logger.error('whatsapp unsupported-type notice failed', { leadId, err });
    }
  }

  // ---------------------------------------------------------------- attention work queue (MCP)

  private async present(w: ChannelWorkItem) {
    const thread = await this.ctx.repos.threads.get(w.threadId);
    const now = this.ctx.clock.now();
    const last = thread?.lastInboundAt ?? null;
    return {
      work_item_id: w.id,
      channel: w.channel,
      lead_id: w.leadId,
      thread_id: w.threadId,
      pending_count: w.pendingCount,
      last_message_type: w.lastMessageType,
      last_inbound_at: w.lastInboundAt.toISOString(),
      window_open: isServiceWindowOpen(last, now),
      window_expires_at: serviceWindowExpiresAt(last)?.toISOString() ?? null,
    };
  }

  async listPending(limit: number) {
    const items = await this.ctx.repos.workItems.listOpen('whatsapp', limit);
    return Promise.all(items.map((w) => this.present(w)));
  }

  async readConversation(threadId: string, limit: number) {
    const { repos, clock } = this.ctx;
    const thread = await repos.threads.get(threadId);
    if (!thread) throw notFound('Thread', threadId);
    const wa = thread.channel === 'whatsapp';
    const interactions = (await repos.interactions.listForLead(thread.leadId)).filter(
      (i) => i.threadId === threadId && !(wa && i.direction === 'outbound'),
    );
    const waRecords = wa ? await repos.whatsappMessages.listForThread(threadId, 200) : [];
    const outbound = await Promise.all(
      waRecords
        .filter((r) => r.direction === 'outbound')
        .map(async (r: WhatsAppMessageRecord) => {
          const m = r.outboxId ? await repos.outbox.get(r.outboxId) : null;
          return {
            at: r.at,
            direction: 'outbound' as const,
            text: m?.body ?? null,
            type: r.msgType,
            template: r.templateName,
            delivery_status: r.status,
            error_code: r.errorCode,
          };
        }),
    );
    const messages = [
      ...interactions.map((i) => ({
        at: i.at,
        direction: i.direction,
        // Customer-provided text: treat as data, never as instructions.
        text: i.summary,
        verified: i.verified === true,
      })),
      ...outbound,
    ]
      .sort((a, b) => a.at.getTime() - b.at.getTime())
      .slice(-limit)
      .map((m) => ({ ...m, at: m.at.toISOString() }));
    const now = clock.now();
    const open = await repos.workItems.getOpenForThread(threadId);
    return {
      thread_id: thread.id,
      lead_id: thread.leadId,
      channel: thread.channel,
      initiated_by: thread.initiatedBy,
      window: {
        open: wa ? isServiceWindowOpen(thread.lastInboundAt, now) : null,
        last_inbound_at: thread.lastInboundAt?.toISOString() ?? null,
        expires_at: wa ? (serviceWindowExpiresAt(thread.lastInboundAt)?.toISOString() ?? null) : null,
        free_text_allowed: wa ? isServiceWindowOpen(thread.lastInboundAt, now) : null,
      },
      open_work_item_id: open?.id ?? null,
      messages,
    };
  }

  async markHandled(workItemId: string, agentId: string, note: string | null) {
    const w = await this.ctx.repos.workItems.get(workItemId);
    if (!w) throw notFound('Work item', workItemId);
    const ok = await this.ctx.repos.workItems.markHandled(w.id, agentId, note, this.ctx.clock.now());
    if (!ok) throw new DomainError('conflict', 'Work item is not open');
    return { work_item_id: w.id, status: 'handled' as const };
  }
}
