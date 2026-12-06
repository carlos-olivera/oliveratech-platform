import {
  abandonmentStage,
  type AbandonmentStage,
  type InsightIntent,
  type InsightOutcome,
  INSIGHT_INTENTS,
  INSIGHT_OUTCOMES,
  isAbandonedCharge,
  isAbandonedQuote,
  QR_SHOWN_STATUSES,
  type UnansweredQuestion,
  type UnansweredStatus,
} from '../domain/analytics.js';
import { DomainError, notFound } from '../domain/errors.js';
import type { Channel } from '../domain/model.js';
import { normalizeQuestion } from './analytics.js';
import { analyticsOf, type AppContext } from './context.js';
import type { CrmService } from './crm-service.js';

const DAY_MS = 86_400_000;
/** Safety cap on rows read for one stats call (a small reseller is far below it). */
const MAX_STATS_ROWS = 50_000;

export const WEB_VISITS_NOTE =
  'Web visits (and the anonymous visit → quote step) live in PostHog; these figures come from the platform ' +
  'database, which is the source of truth for quotes, QR charges, payments and activations.';

const round = (n: number, digits = 3) => Math.round(n * 10 ** digits) / 10 ** digits;
const ratio = (num: number, den: number) => (den > 0 ? round(num / den) : null);

/** Nearest-rank percentile of an ascending-sorted list. */
export function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1] ?? null;
}

/**
 * Read-only business metrics for agents (funnel, abandonment, conversations, KB gaps) and the two
 * minimal non-money writes (conversation outcome, unanswered question). Nothing here can change
 * orders, quotes, charges, the ledger or prices.
 */
export class AnalyticsService {
  constructor(
    private readonly ctx: AppContext,
    private readonly crm: CrmService,
  ) {}

  /** [now − days, now] — the exclusive repo upper bound is moved 1 ms past now so "now" is included. */
  private window(days: number) {
    const now = this.ctx.clock.now().getTime();
    return { from: new Date(now - days * DAY_MS), to: new Date(now + 1) };
  }

  async funnelStats(q: {
    days: number;
    productType?: string | null;
    channel?: Channel | null;
    includeRevenue: boolean;
  }) {
    const { from, to } = this.window(q.days);
    const repo = this.ctx.repos.analytics;
    const rows = await repo.quoteCohort({
      from,
      to,
      productType: q.productType,
      channel: q.channel,
      limit: MAX_STATS_ROWS,
    });
    const leads = await repo.countLeadsCreated({ from, to, channel: q.channel });
    const qrShown = (s: string | null) => (QR_SHOWN_STATUSES as readonly string[]).includes(s ?? '');
    const paidRows = rows.filter((r) => r.chargeStatus === 'paid');
    const counts = {
      leads_created: leads,
      quotes_created: rows.length,
      terms_accepted: rows.filter((r) => r.termsAccepted).length,
      charges_issued: rows.filter((r) => qrShown(r.chargeStatus)).length,
      paid: paidRows.length,
      active: rows.filter((r) => r.orderState === 'active').length,
    };
    const order = Object.keys(counts) as Array<keyof typeof counts>;
    const steps = order.map((step, i) => ({
      step,
      count: counts[step],
      rate_from_previous: i === 0 ? null : ratio(counts[step], counts[order[i - 1] as keyof typeof counts]),
    }));
    const abandoned = rows.filter((r) => isAbandonedQuote(r, to));
    const minutes = paidRows
      .filter((r) => r.chargeUpdatedAt)
      .map((r) => ((r.chargeUpdatedAt as Date).getTime() - r.quoteCreatedAt.getTime()) / 60_000)
      .sort((a, b) => a - b);
    const p50 = percentile(minutes, 50);
    const p90 = percentile(minutes, 90);
    const result: Record<string, unknown> = {
      window: { days: q.days, from: from.toISOString(), to: to.toISOString() },
      filters: { product_type: q.productType ?? null, channel: q.channel ?? null },
      steps,
      quote_to_paid_rate: ratio(counts.paid, counts.quotes_created),
      abandoned: {
        quote_expired_unpaid: abandoned.length,
        quoted_only: abandoned.filter((r) => abandonmentStage(r) === 'quoted_only').length,
        qr_issued: abandoned.filter((r) => abandonmentStage(r) === 'qr_issued').length,
        qr_expired_unpaid: rows.filter((r) => isAbandonedCharge(r, to)).length,
      },
      quote_to_payment_minutes: {
        median: p50 === null ? null : round(p50, 1),
        p90: p90 === null ? null : round(p90, 1),
        samples: minutes.length,
      },
      truncated: rows.length >= MAX_STATS_ROWS,
      note:
        `${WEB_VISITS_NOTE} Cohort = quotes created in the window; leads_created is not filtered by ` +
        'product_type.',
    };
    if (q.includeRevenue) {
      const byCurrency = new Map<string, { paid_minor: number; payments: number }>();
      for (const r of paidRows) {
        const t = byCurrency.get(r.currency) ?? { paid_minor: 0, payments: 0 };
        t.paid_minor += r.amountMinor;
        t.payments += 1;
        byCurrency.set(r.currency, t);
      }
      result.revenue = [...byCurrency.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([currency, t]) => ({ currency, ...t }));
    }
    return result;
  }

  async listAbandonedQuotes(q: {
    days: number;
    stage?: AbandonmentStage | null;
    limit: number;
    includeAmount: boolean;
  }) {
    const { from, to } = this.window(q.days);
    const rows = await this.ctx.repos.analytics.listAbandonedQuotes({
      expiredFrom: from,
      expiredTo: to,
      stage: q.stage,
      limit: q.limit,
    });
    const items = [];
    // Newest expiry first for the agent; the repo returns oldest first.
    for (const r of [...rows].reverse()) {
      items.push({
        quote_id: r.quoteId,
        order_id: r.orderId,
        lead_id: r.leadId,
        product_type: r.productType,
        sku: r.sku,
        quantity: r.quantity,
        stage: abandonmentStage(r),
        expired_at: r.validUntil.toISOString(),
        hours_since_expiry: round((to.getTime() - r.validUntil.getTime()) / 3_600_000, 1),
        lead_stage: r.leadStage,
        has_marketing_consent: await this.crm.hasConsent(r.leadId, 'marketing'),
        ...(q.includeAmount ? { amount_minor: r.amountMinor, currency: r.currency } : {}),
      });
    }
    return {
      window: { days: q.days },
      count: items.length,
      items,
      note:
        'Unpaid quotes whose validity ended while waiting for the customer; paid, held or cancelled orders are ' +
        'excluded. A follow-up needs a NEW quote; marketing messages require has_marketing_consent=true.',
    };
  }

  async recordConversationOutcome(input: {
    leadId: string;
    threadId: string | null;
    intent: InsightIntent;
    outcome: InsightOutcome;
    kbGap: boolean;
    agentId: string;
  }) {
    const lead = await this.crm.requireLead(input.leadId);
    let channel: Channel = lead.contactChannel;
    if (input.threadId) {
      const thread = await this.ctx.repos.threads.get(input.threadId);
      if (!thread || thread.leadId !== lead.id) throw notFound('Thread', input.threadId);
      channel = thread.channel;
    }
    const now = this.ctx.clock.now();
    const r = await this.ctx.repos.insights.insertOnce({
      id: this.ctx.ids.next('cin'),
      threadId: input.threadId,
      leadId: lead.id,
      channel,
      locale: lead.locale,
      intent: input.intent,
      outcome: input.outcome,
      kbGap: input.kbGap,
      recordedBy: input.agentId,
      recordedAt: now,
      recordedDay: now.toISOString().slice(0, 10),
    });
    if (!r.duplicate) {
      analyticsOf(this.ctx).emit('conversation_outcome', lead.id, {
        intent: input.intent,
        outcome: input.outcome,
        channel,
        kb_gap: input.kbGap,
      });
    }
    return r;
  }

  async conversationStats(q: { days: number; channel?: Channel | null; intent?: InsightIntent | null }) {
    const { from, to } = this.window(q.days);
    const rows = await this.ctx.repos.insights.list({
      from,
      to,
      channel: q.channel,
      intent: q.intent,
      limit: MAX_STATS_ROWS,
    });
    const zero = () =>
      Object.fromEntries(INSIGHT_OUTCOMES.map((o) => [o, 0])) as Record<InsightOutcome, number>;
    const byOutcome = zero();
    const byIntent = new Map<InsightIntent, Record<InsightOutcome, number> & { total: number }>();
    for (const r of rows) {
      byOutcome[r.outcome] += 1;
      const t = byIntent.get(r.intent) ?? { ...zero(), total: 0 };
      t[r.outcome] += 1;
      t.total += 1;
      byIntent.set(r.intent, t);
    }
    const total = rows.length;
    const topUnresolved = [...byIntent.entries()]
      .map(([intent, t]) => ({ intent, not_resolved: t.total - t.resolved }))
      .filter((x) => x.not_resolved > 0)
      .sort(
        (a, b) =>
          b.not_resolved - a.not_resolved ||
          INSIGHT_INTENTS.indexOf(a.intent) - INSIGHT_INTENTS.indexOf(b.intent),
      )
      .slice(0, 5);
    return {
      window: { days: q.days, from: from.toISOString(), to: to.toISOString() },
      filters: { channel: q.channel ?? null, intent: q.intent ?? null },
      total,
      resolution_rate: ratio(byOutcome.resolved, total),
      escalation_rate: ratio(byOutcome.escalated, total),
      by_outcome: byOutcome,
      by_intent: Object.fromEntries(
        INSIGHT_INTENTS.filter((i) => byIntent.has(i)).map((i) => [i, byIntent.get(i)]),
      ),
      kb_gap_count: rows.filter((r) => r.kbGap).length,
      top_unresolved_intents: topUnresolved,
      truncated: total >= MAX_STATS_ROWS,
    };
  }

  /**
   * Records a question the KB could not answer (redacted, merged by hash). Best-effort when called
   * from the search path: returns null instead of throwing.
   */
  async recordUnansweredQuestion(input: {
    question: string;
    locale: string | null;
    channel: Channel | null;
    intent: InsightIntent | null;
    bestScore: number | null;
    source: 'auto' | 'agent';
  }): Promise<{ question: UnansweredQuestion; redacted: boolean } | null> {
    const n = normalizeQuestion(input.question);
    const locale = input.locale ?? this.ctx.rules.defaultLocale;
    const now = this.ctx.clock.now();
    const bestScore =
      input.bestScore !== null && Number.isFinite(input.bestScore) ? round(input.bestScore) : null;
    const stored = await this.ctx.repos.unansweredQuestions.upsert({
      id: this.ctx.ids.next('unq'),
      questionHash: n.hash,
      question: n.question,
      locale,
      channel: input.channel,
      intent: input.intent,
      status: 'open',
      occurrences: 1,
      firstSeenAt: now,
      lastSeenAt: now,
      bestScore,
      resolvedBy: null,
      resolvedAt: null,
    });
    analyticsOf(this.ctx).emit('kb_gap_detected', null, {
      intent: input.intent ?? 'unknown',
      locale,
      channel: input.channel ?? 'unknown',
      source: input.source,
    });
    return { question: stored, redacted: n.redacted };
  }

  /** KB search path hook: never throws, never changes the search result. */
  async captureKbGap(input: { query: string; locale: string | null; bestScore: number }) {
    try {
      await this.recordUnansweredQuestion({
        question: input.query,
        locale: input.locale,
        channel: null,
        intent: null,
        bestScore: input.bestScore,
        source: 'auto',
      });
    } catch (err) {
      this.ctx.logger.warn('kb gap capture failed', { err });
    }
  }

  async listUnansweredQuestions(q: {
    status: UnansweredStatus | null;
    days: number | null;
    minOccurrences: number;
    limit: number;
  }) {
    const seenSince = q.days ? this.window(q.days).from : null;
    return this.ctx.repos.unansweredQuestions.list({
      status: q.status,
      seenSince,
      minOccurrences: q.minOccurrences,
      limit: q.limit,
    });
  }

  /** Board-only (CLI): a human marks a KB gap as covered or dismissed. Never exposed via MCP. */
  async resolveKbGap(id: string, status: Exclude<UnansweredStatus, 'open'>, boardActor: string) {
    if (status !== 'added_to_kb' && status !== 'dismissed') {
      throw new DomainError('invalid_input', 'status must be added_to_kb or dismissed');
    }
    if (!(await this.ctx.repos.unansweredQuestions.get(id))) throw notFound('Unanswered question', id);
    await this.ctx.repos.unansweredQuestions.setStatus(id, status, boardActor, this.ctx.clock.now());
    this.ctx.logger.info('board resolved kb gap', { questionId: id, state: status, agentId: boardActor });
    return this.ctx.repos.unansweredQuestions.get(id);
  }
}

export const presentQuestion = (q: UnansweredQuestion) => ({
  id: q.id,
  question: q.question,
  occurrences: q.occurrences,
  first_seen_at: q.firstSeenAt.toISOString(),
  last_seen_at: q.lastSeenAt.toISOString(),
  intent: q.intent,
  locale: q.locale,
  channel: q.channel,
  best_score: q.bestScore,
  question_status: q.status,
});

/**
 * Abandonment sweep (use case): finds quotes whose validity passed unpaid and QR charges that expired
 * unpaid, and emits `quote_abandoned` / `qr_abandoned` exactly once per quote/charge (dedupe table
 * `analytics_emitted`). Read + dedupe-insert only: it never changes order, quote or charge state.
 */
export class AbandonmentSweep {
  constructor(
    private readonly ctx: AppContext,
    private readonly opts: { lookbackDays: number; limit: number } = { lookbackDays: 30, limit: 200 },
  ) {}

  async run(): Promise<{ quotes: number; charges: number }> {
    const emitter = analyticsOf(this.ctx);
    const done = { quotes: 0, charges: 0 };
    if (!emitter.enabled) return done;
    const { repos, clock, logger } = this.ctx;
    const now = clock.now();
    const window = {
      expiredFrom: new Date(now.getTime() - this.opts.lookbackDays * DAY_MS),
      expiredTo: now,
      notEmitted: true,
      limit: this.opts.limit,
    };
    try {
      for (const r of await repos.analytics.listAbandonedQuotes(window)) {
        if (!(await repos.analytics.markEmitted('quote_abandoned', r.quoteId, now))) continue;
        emitter.emit('quote_abandoned', r.leadId, {
          product_type: r.productType,
          stage: abandonmentStage(r),
        });
        done.quotes++;
      }
    } catch (err) {
      logger.warn('abandonment sweep (quotes) failed; will retry next run', { err });
    }
    try {
      for (const r of await repos.analytics.listAbandonedCharges(window)) {
        if (!r.chargeId || !(await repos.analytics.markEmitted('qr_abandoned', r.chargeId, now))) continue;
        emitter.emit('qr_abandoned', r.leadId, {
          product_type: r.productType,
          provider: r.chargeProvider ?? 'unknown',
        });
        done.charges++;
      }
    } catch (err) {
      logger.warn('abandonment sweep (charges) failed; will retry next run', { err });
    }
    return done;
  }
}
