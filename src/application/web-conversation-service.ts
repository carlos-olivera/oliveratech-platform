import { createHmac } from 'node:crypto';
import type { WebChannel, WebConversationRecord } from '../domain/model.js';
import { boliviaDay, boliviaDayRange, boliviaMonth, boliviaMonthRange } from '../domain/time.js';
import {
  isPostChargeState,
  NO_PAYMENT_STATUS,
  publicDomainOf,
  publicPaymentStatus,
  type PublicPaymentStatusView,
  voiceAvailability,
  WEB_RECENT_ORDER_MS,
} from '../domain/web-agent.js';
import { redactString } from '../observability/logger.js';
import { analyticsOf, type AppContext, webSettingsOf } from './context.js';
import { isOrderPaid } from './orders.js';

/** Actor recorded on CRM notes written from the post-call webhook (code, not an LLM). */
export const ELEVENLABS_WEBHOOK_ACTOR = 'system:elevenlabs-webhook';
export const WEB_SUMMARY_MAX = 2000;
/** Opaque browser id accepted from the website (`ot_sid` / `?sid=`). */
export const WEB_SID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const MONTH_CACHE_MS = 30_000;

/** HMAC-SHA256 hex of the opaque browser id. The id itself is never stored. */
export function subjectKeyFor(key: string, sid: string): string {
  return createHmac('sha256', key).update(`ot_sid:${sid}`, 'utf8').digest('hex');
}

export type PostCallResult = { status: 200; outcome: string } | { status: 400 | 401 | 404; reason: string };

/**
 * Web-agent conversations: the ElevenLabs post-call webhook (usage rows, CRM note when the
 * conversation is linked to a lead) and the public availability status for the website widget.
 * Transcripts and audio are never stored; the summary is stored only as a CRM note of a linked lead.
 */
export class WebConversationService {
  private monthCache: { month: string; seconds: number; at: number } | null = null;

  constructor(private readonly ctx: AppContext) {}

  async ingestPostCall(req: {
    rawBody: Buffer;
    signature: string | string[] | undefined;
  }): Promise<PostCallResult> {
    const { logger, clock } = this.ctx;
    const settings = webSettingsOf(this.ctx);
    const verifier = settings.elevenlabs.verifier;
    if (!settings.elevenlabs.enabled || !verifier) return { status: 404, reason: 'disabled' };
    const v = verifier.verify(req.rawBody, req.signature, clock.now());
    if (!v.ok) {
      logger.warn('elevenlabs webhook rejected', { reason: v.reason });
      return { status: 401, reason: v.reason };
    }
    let payload: unknown;
    try {
      payload = JSON.parse(req.rawBody.toString('utf8'));
    } catch {
      return { status: 400, reason: 'invalid_json' };
    }
    const parsed = verifier.parse(payload);
    if (parsed.kind === 'invalid') {
      logger.warn('elevenlabs webhook payload unusable', { reason: parsed.reason });
      return { status: 400, reason: parsed.reason };
    }
    if (parsed.kind === 'ignored') return { status: 200, outcome: `ignored:${parsed.type}` };
    const e = parsed.event;
    if (!settings.elevenlabs.agentIds.includes(e.agentId)) {
      logger.warn('elevenlabs webhook for a non allow-listed agent ignored');
      return { status: 200, outcome: 'ignored:agent' };
    }

    // Missing/unknown mode counts as voice: conservative for the monthly voice cap.
    const channel: WebChannel = e.mode === 'chat' ? 'web_chat' : 'web_voice';
    const subjectKey = e.sid && settings.subjectKey ? subjectKeyFor(settings.subjectKey, e.sid) : null;
    const now = clock.now();
    const result = await this.ctx.tx.run(async (tx) => {
      // Link and lead are read inside the transaction with the lead row locked: erasure locks the same
      // row first, so a concurrent erasure either completes before (→ no link) or waits for us and then
      // removes what we wrote.
      const link = await tx.webConversations.getLink(e.conversationId);
      const lead = link ? await tx.leads.lockForUpdate(link.leadId) : null;
      const leadId = lead && !lead.erasedAt ? lead.id : null;
      const record: WebConversationRecord = {
        conversationId: e.conversationId,
        channel,
        startedAt: e.startedAt,
        durationSecs: e.durationSecs,
        leadId,
        handoffId: leadId ? (link?.handoffId ?? null) : null,
        subjectKey,
        callSuccessful: e.callSuccessful,
        recordedAt: now,
      };
      const note = leadId && e.summary ? redactString(e.summary.trim()).slice(0, WEB_SUMMARY_MAX) : null;
      if (!(await tx.webConversations.insertIfNew(record))) return null;
      if (leadId && note) {
        // Internal note on a new thread of the web channel; nothing else about the lead changes.
        const threadId = this.ctx.ids.next('thr');
        await tx.threads.insert({
          id: threadId,
          leadId,
          channel,
          initiatedBy: 'business',
          lastInboundAt: null,
          createdAt: now,
        });
        await tx.interactions.insert({
          id: this.ctx.ids.next('int'),
          threadId,
          leadId,
          direction: 'internal_note',
          summary: note,
          agentId: ELEVENLABS_WEBHOOK_ACTOR,
          at: now,
          verified: false,
        });
      }
      return record;
    });
    if (!result) return { status: 200, outcome: 'duplicate' };
    const record = result;
    const leadId = record.leadId;
    this.monthCache = null;

    const analytics = analyticsOf(this.ctx);
    const who = { subjectKey: leadId ? null : subjectKey };
    analytics.emit(
      'web_conversation_started',
      leadId,
      { channel, via_handoff: record.handoffId !== null },
      { ...who, timestamp: e.startedAt },
    );
    if (channel === 'web_voice') {
      analytics.emit(
        'voice_minutes',
        leadId,
        {
          minutes: Math.min(600, Math.round(e.durationSecs / 6) / 10),
          over_limit: e.durationSecs > settings.voice.maxCallSeconds,
        },
        { ...who, timestamp: e.startedAt },
      );
    }
    logger.info('web conversation recorded', { channel, leadId, linked: leadId !== null });
    return { status: 200, outcome: 'recorded' };
  }

  /** Voice seconds used in the current La Paz month (short cache: the public status is polled). */
  private async monthVoiceSeconds(now: Date): Promise<number> {
    const month = boliviaMonth(now);
    if (
      this.monthCache &&
      this.monthCache.month === month &&
      now.getTime() - this.monthCache.at < MONTH_CACHE_MS
    )
      return this.monthCache.seconds;
    const { from, to } = boliviaMonthRange(month);
    const seconds = (await this.ctx.repos.webConversations.usageByDay(from, to))
      .filter((u) => u.channel === 'web_voice')
      .reduce((s, u) => s + u.seconds, 0);
    this.monthCache = { month, seconds, at: now.getTime() };
    return seconds;
  }

  /** Public widget status: availability and limits only (no totals, no cap figures). */
  async status(sid: string) {
    const settings = webSettingsOf(this.ctx);
    const v = settings.voice;
    const now = this.ctx.clock.now();
    const monthMinutes = (await this.monthVoiceSeconds(now)) / 60;
    const today = boliviaDayRange(boliviaDay(now));
    const callsToday = settings.subjectKey
      ? await this.ctx.repos.webConversations.countForSubject({
          subjectKey: subjectKeyFor(settings.subjectKey, sid),
          channel: 'web_voice',
          ...today,
        })
      : 0;
    const a = voiceAvailability(now, monthMinutes, v.monthlyCapMinutes, callsToday, v);
    return {
      chat_enabled: true,
      voice_enabled: a.voice_enabled,
      voice_mode: a.voice_mode,
      reason: a.reason,
      limits: {
        voice_max_call_seconds: v.maxCallSeconds,
        voice_warn_at_seconds: v.warnAtSeconds,
        chat_max_session_seconds: v.chatMaxSessionSeconds,
        voice_inactivity_seconds: v.voiceInactivitySeconds,
        chat_inactivity_seconds: v.chatInactivitySeconds,
        voice_calls_per_day: v.callsPerSubjectPerDay,
      },
      voice_calls_today: callsToday,
    };
  }

  /**
   * Public payment status for the website widget, keyed by the ElevenLabs conversation id (a bearer secret
   * known to the browser and ElevenLabs only). Read-only: reflects what the verified payment webhook and
   * fulfillment already wrote; never calls the payment provider. The view is status + domain only and is
   * identical for an unknown cid, an unlinked or erased lead and a lead without a recent charged order.
   * `known` (the cid is linked to a live lead) is for the caller's failure brake and is never returned.
   */
  async paymentStatus(cid: string): Promise<{ view: PublicPaymentStatusView; known: boolean }> {
    const { repos, clock } = this.ctx;
    const none = { view: NO_PAYMENT_STATUS, known: false };
    const link = await repos.webConversations.getLink(cid);
    if (!link) return none;
    const lead = await repos.leads.get(link.leadId);
    if (!lead || lead.erasedAt) return none;
    const now = clock.now();
    const since = now.getTime() - WEB_RECENT_ORDER_MS;
    const recent = (await repos.orders.listForLead(lead.id))
      .filter((o) => o.createdAt.getTime() > since)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    for (const order of recent) {
      const charge = order.currentQuoteId ? await repos.charges.getByQuote(order.currentQuoteId) : null;
      if (!charge && !isPostChargeState(order.state)) continue;
      const held =
        order.state === 'awaiting_human'
          ? {
              paid: await isOrderPaid(repos, order),
              openQr:
                charge?.status === 'qr_issued' &&
                (charge.expiresAt === null || charge.expiresAt.getTime() > now.getTime()),
            }
          : undefined;
      const status = publicPaymentStatus(order.state, held);
      return {
        view: { status, domain: status === 'none' ? null : publicDomainOf(order.facts) },
        known: true,
      };
    }
    return { view: NO_PAYMENT_STATUS, known: true };
  }
}
