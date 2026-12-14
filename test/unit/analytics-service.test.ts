import { describe, expect, it } from 'vitest';
import { percentile } from '../../src/application/analytics-service.js';
import { pseudonymousId } from '../../src/application/analytics.js';
import { AGENT_ROLES } from '../../src/domain/model.js';
import { ROLE_TOOLS } from '../../src/mcp/roles.js';
import { TOOLS_BY_NAME } from '../../src/mcp/tools.js';
import type { AnalyticsEvent, AnalyticsSink } from '../../src/ports/analytics.js';
import {
  createHarness,
  type Harness,
  kaiaWebhook,
  paidData,
  quoteAndCharge,
  RecordingAnalyticsSink,
  TEST_PSEUDONYM_KEY,
  verifyLeadContact,
} from '../helpers/harness.js';

const CONFIRM = {
  values: { domain: 'example-customer.test', adminEmail: 'admin@example-customer.test' },
  read_back_values: { domain: 'example-customer.test', adminEmail: 'admin@example-customer.test' },
};

async function pay(h: Harness, quoteId: string, eventId: string) {
  const data = await paidData(h, quoteId);
  await h.services.paymentEvents.ingest(
    kaiaWebhook({ eventId, type: 'charge.paid', data, at: h.clock.now() }),
  );
  await h.services.paymentEvents.processPending();
}

/** Quote only (no terms, no charge) for a fresh web-chat lead. */
async function quoteOnly(h: Harness) {
  const lead = await h.call('sales', 'upsert_lead', { channel: 'web_chat' });
  await verifyLeadContact(h, lead.data.lead_id);
  const q = await h.call('sales', 'create_quote', {
    lead_id: lead.data.lead_id,
    product_type: 'workspace',
    sku: 'ws-starter',
    quantity: 1,
    term_months: 12,
    facts: { domain: 'example-customer.test' },
  });
  if (!q.ok) throw new Error(JSON.stringify(q.error));
  return { leadId: lead.data.lead_id as string, quoteId: q.data.quote.quote_id as string };
}

/**
 * Seed: A = paid 10 min after quoting and activated; B = QR issued, never paid; C = quote only.
 * Then 25 h pass: B and C are abandoned, B's QR expired unpaid.
 */
async function seedFunnel(h: Harness) {
  const a = await quoteAndCharge(h);
  h.clock.advanceMs(10 * 60_000);
  await pay(h, a.quoteId, 'evt_seed_a');
  await h.call('sales', 'confirm_provisioning_data', { order_id: a.orderId, ...CONFIRM });
  const b = await quoteAndCharge(h);
  const c = await quoteOnly(h);
  h.clock.advanceHours(25);
  return { a, b, c };
}

describe('server-side events in the money path', () => {
  it('emits lead → quote → terms → QR → payment → active, pseudonymous, after the writes', async () => {
    const sink = new RecordingAnalyticsSink();
    const h = await createHarness({ analyticsSink: sink });
    const { leadId, orderId, quoteId } = await quoteAndCharge(h);
    await pay(h, quoteId, 'evt_ev_1');
    await h.call('sales', 'confirm_provisioning_data', { order_id: orderId, ...CONFIRM });
    expect(sink.names()).toEqual([
      'lead_created',
      'quote_created',
      'terms_accepted',
      'charge_issued',
      'payment_confirmed',
      'order_active',
    ]);
    const pid = pseudonymousId(TEST_PSEUDONYM_KEY, leadId);
    expect(sink.events.every((e) => e.distinctId === pid)).toBe(true);
    expect(sink.events.find((e) => e.event === 'quote_created')?.properties).toEqual({
      product_type: 'workspace',
      sku: 'ws-starter',
      operation: 'new',
      quantity: 2,
      amount_minor: 19115,
      currency: 'BOB',
      channel: 'whatsapp',
      held: false,
    });
    expect(sink.events.find((e) => e.event === 'payment_confirmed')?.properties).toMatchObject({
      late: false,
      held: false,
      amount_minor: 19115,
    });
    // A reused QR is not a new "QR generated" event.
    await h.call('sales', 'issue_charge', { quote_id: quoteId });
    expect(sink.names().filter((n) => n === 'charge_issued')).toHaveLength(1);
  });

  it('a throwing sink never changes business outcomes', async () => {
    const throwing: AnalyticsSink = {
      enabled: true,
      capture: () => {
        throw new Error('sink down');
      },
      flush: async () => {},
      shutdown: async () => {},
    };
    const h = await createHarness({ analyticsSink: throwing });
    const { orderId, quoteId, charge } = await quoteAndCharge(h);
    expect(charge.ok).toBe(true);
    await pay(h, quoteId, 'evt_throw_1');
    const r = await h.call('sales', 'confirm_provisioning_data', { order_id: orderId, ...CONFIRM });
    expect(r.data.state).toBe('active');
    expect(h.services.ctx.analytics?.dropped.sink_error).toBeGreaterThan(0);
  });

  it('without analytics configured nothing is emitted and the money path is unchanged', async () => {
    const h = await createHarness();
    const { quoteId } = await quoteAndCharge(h);
    await pay(h, quoteId, 'evt_noop_1');
    expect(h.services.ctx.analytics).toBeUndefined();
    expect((await h.services.abandonmentSweep.run()).quotes).toBe(0);
  });
});

describe('abandonment (DB is the source of truth)', () => {
  it('sweep emits quote_abandoned / qr_abandoned exactly once, never for paid orders, without changing state', async () => {
    const sink = new RecordingAnalyticsSink();
    const h = await createHarness({ analyticsSink: sink });
    const { a, b, c } = await seedFunnel(h);
    const before = await Promise.all([a, b].map((x) => h.repos.orders.get(x.orderId)));
    sink.events.length = 0;

    expect(await h.services.abandonmentSweep.run()).toEqual({ quotes: 2, charges: 1 });
    const byEvent = (n: string) => sink.events.filter((e: AnalyticsEvent) => e.event === n);
    expect(
      byEvent('quote_abandoned')
        .map((e) => e.properties.stage)
        .sort(),
    ).toEqual(['qr_issued', 'quoted_only']);
    expect(byEvent('qr_abandoned')).toHaveLength(1);
    expect(byEvent('qr_abandoned')[0]?.distinctId).toBe(pseudonymousId(TEST_PSEUDONYM_KEY, b.leadId));
    expect(sink.events.some((e) => e.distinctId === pseudonymousId(TEST_PSEUDONYM_KEY, c.leadId))).toBe(true);

    expect(await h.services.abandonmentSweep.run()).toEqual({ quotes: 0, charges: 0 });
    expect(sink.events).toHaveLength(3);
    const after = await Promise.all([a, b].map((x) => h.repos.orders.get(x.orderId)));
    expect(after.map((o) => o?.state)).toEqual(before.map((o) => o?.state));
  });

  it('sweep tolerates DB hiccups (logs and continues with the next query)', async () => {
    const sink = new RecordingAnalyticsSink();
    const h = await createHarness({ analyticsSink: sink });
    await seedFunnel(h);
    const original = h.repos.analytics.listAbandonedQuotes;
    h.repos.analytics.listAbandonedQuotes = async () => {
      throw new Error('connection reset');
    };
    sink.events.length = 0;
    await expect(h.services.abandonmentSweep.run()).resolves.toEqual({ quotes: 0, charges: 1 });
    h.repos.analytics.listAbandonedQuotes = original;
    expect((await h.services.abandonmentSweep.run()).quotes).toBe(2);
  });

  it('list_abandoned_quotes: no contact data, excludes paid orders, filters by stage, amount per role', async () => {
    const h = await createHarness();
    const { a, b, c } = await seedFunnel(h);
    const r = await h.call('sales', 'list_abandoned_quotes', {});
    expect(r.ok).toBe(true);
    const ids = r.data.items.map((i: { quote_id: string }) => i.quote_id).sort();
    expect(ids).toEqual([b.quoteId, c.quoteId].sort());
    expect(ids).not.toContain(a.quoteId);
    const item = r.data.items.find((i: { quote_id: string }) => i.quote_id === b.quoteId);
    expect(item).toMatchObject({
      order_id: b.orderId,
      lead_id: b.leadId,
      stage: 'qr_issued',
      has_marketing_consent: false,
      hours_since_expiry: 1,
      amount_minor: 19115,
      currency: 'BOB',
    });
    const text = JSON.stringify(r.data);
    for (const leak of [
      '59100000000',
      'Cliente Prueba',
      'example-customer',
      'qr_payload',
      'provider_reference',
    ])
      expect(text).not.toContain(leak);
    const qo = await h.call('ceo', 'list_abandoned_quotes', { stage: 'quoted_only' });
    expect(qo.data.items.map((i: { quote_id: string }) => i.quote_id)).toEqual([c.quoteId]);
    const noAmount = await h.services.analytics.listAbandonedQuotes({
      days: 7,
      limit: 50,
      includeAmount: false,
    });
    expect(JSON.stringify(noAmount)).not.toContain('amount_minor');
    // Outside the window → not listed.
    h.clock.advanceHours(24 * 8);
    expect((await h.call('sales', 'list_abandoned_quotes', { days: 7 })).data.count).toBe(0);
  });
});

describe('funnel stats math (memory adapter)', () => {
  it('counts, rates, abandonment and quote→payment minutes; revenue only for finance/ceo', async () => {
    const h = await createHarness();
    await seedFunnel(h);
    const r = await h.call('ceo', 'get_funnel_stats', { days: 7 });
    expect(r.ok).toBe(true);
    const counts = Object.fromEntries(
      r.data.steps.map((s: { step: string; count: number }) => [s.step, s.count]),
    );
    expect(counts).toEqual({
      leads_created: 2,
      quotes_created: 3,
      terms_accepted: 2,
      charges_issued: 2,
      paid: 1,
      active: 1,
    });
    const rate = (step: string) =>
      r.data.steps.find((s: { step: string }) => s.step === step).rate_from_previous as number | null;
    expect(rate('leads_created')).toBeNull();
    expect(rate('terms_accepted')).toBe(0.667);
    expect(rate('paid')).toBe(0.5);
    expect(r.data.quote_to_paid_rate).toBe(0.333);
    expect(r.data.abandoned).toEqual({
      quote_expired_unpaid: 2,
      quoted_only: 1,
      qr_issued: 1,
      qr_expired_unpaid: 1,
    });
    expect(r.data.quote_to_payment_minutes).toEqual({ median: 10, p90: 10, samples: 1 });
    expect(r.data.revenue).toEqual([{ currency: 'BOB', paid_minor: 19115, payments: 1 }]);
    expect(r.data.note).toMatch(/PostHog/);

    const fin = await h.call('finance_supervisor', 'get_funnel_stats', {});
    expect(fin.data.revenue).toBeDefined();
    const mkt = await h.call('marketing', 'get_funnel_stats', { days: 7 });
    expect(mkt.data.revenue).toBeUndefined();
    expect(JSON.stringify(mkt.data)).not.toContain('paid_minor');

    const web = await h.call('ceo', 'get_funnel_stats', { channel: 'web_chat' });
    expect(web.data.steps[1].count).toBe(1);
    const other = await h.call('ceo', 'get_funnel_stats', { product_type: 'virtual-card' });
    expect(other.data.steps[1].count).toBe(0);
  });

  it('nearest-rank percentiles', () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50)).toBe(5);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90)).toBe(9);
    expect(percentile([7], 90)).toBe(7);
  });
});

describe('conversation insights', () => {
  it('validates thread ownership, is idempotent per thread/intent/outcome/day and emits once', async () => {
    const sink = new RecordingAnalyticsSink();
    const h = await createHarness({ analyticsSink: sink });
    const { leadId } = await quoteAndCharge(h);
    const other = await quoteOnly(h);
    const thread = (await h.repos.threads.listForLead(leadId))[0]!;
    const args = { lead_id: leadId, thread_id: thread.id, intent: 'pricing', outcome: 'resolved' };
    const first = await h.call('attention', 'record_conversation_outcome', args);
    expect(first.data).toMatchObject({ duplicate: false });
    expect(first.data.insight_id).toMatch(/^cin_/);
    const again = await h.call('attention', 'record_conversation_outcome', args);
    expect(again.data).toEqual({ insight_id: first.data.insight_id, duplicate: true });
    h.clock.advanceHours(24);
    expect((await h.call('attention', 'record_conversation_outcome', args)).data.duplicate).toBe(false);
    expect(sink.names().filter((n) => n === 'conversation_outcome')).toHaveLength(2);
    const foreign = await h.call('support', 'record_conversation_outcome', {
      ...args,
      lead_id: other.leadId,
    });
    expect(foreign.error.code).toBe('not_found');
    const stored = await h.repos.insights.listForLead(leadId);
    expect(stored[0]).toMatchObject({ channel: 'whatsapp', locale: 'es', kbGap: false });
    expect(Object.keys(stored[0]!)).not.toContain('summary');
  });

  it('get_conversation_stats: totals, rates, breakdowns and top unresolved intents', async () => {
    const h = await createHarness();
    const leads = [];
    for (let i = 0; i < 4; i++)
      leads.push((await h.call('attention', 'upsert_lead', { channel: 'web_chat' })).data.lead_id);
    const rec = (lead: string, intent: string, outcome: string, kb_gap = false) =>
      h.call('support', 'record_conversation_outcome', { lead_id: lead, intent, outcome, kb_gap });
    await rec(leads[0], 'pricing', 'resolved');
    await rec(leads[1], 'pricing', 'escalated');
    await rec(leads[2], 'billing_payment', 'unresolved', true);
    await rec(leads[3], 'support_howto', 'resolved');
    const s = await h.call('qa', 'get_conversation_stats', {});
    expect(s.data).toMatchObject({
      total: 4,
      resolution_rate: 0.5,
      escalation_rate: 0.25,
      kb_gap_count: 1,
      by_outcome: { resolved: 2, unresolved: 1, escalated: 1, abandoned: 0 },
      top_unresolved_intents: [
        { intent: 'pricing', not_resolved: 1 },
        { intent: 'billing_payment', not_resolved: 1 },
      ],
    });
    expect(s.data.by_intent.pricing).toEqual({
      resolved: 1,
      unresolved: 0,
      escalated: 1,
      abandoned: 0,
      total: 2,
    });
    const pricingOnly = await h.call('support', 'get_conversation_stats', { intent: 'pricing' });
    expect(pricingOnly.data.total).toBe(2);
    const voice = await h.call('ceo', 'get_conversation_stats', { channel: 'web_voice' });
    expect(voice.data.total).toBe(0);
  });
});

describe('KB gaps', () => {
  const Q =
    '¿Tienen soporte para astronautas en órbita? escríbanme a ana.perez@example-customer.test o al +591 70000001, NIT 1234567019 https://user:pw@evil.test/x';

  it('search with no confident answer records a redacted, deduplicated gap and emits kb_gap_detected; result unchanged', async () => {
    const sink = new RecordingAnalyticsSink();
    const h = await createHarness({ analyticsSink: sink });
    const r = await h.call('attention', 'search_knowledge', { query: Q });
    expect(r.data.confirmed).toBe(false);
    expect(Object.keys(r.data).sort()).toEqual(
      [
        'as_of',
        'confidence',
        'confirmed',
        'guidance',
        'results',
        'structured_data_notice',
        'use_tools_for',
      ].sort(),
    );
    await h.call('sales', 'search_knowledge', { query: Q });
    const list = await h.call('support', 'list_unanswered_questions', {});
    expect(list.data.count).toBe(1);
    const item = list.data.items[0];
    expect(item).toMatchObject({ occurrences: 2, locale: 'es', question_status: 'open', intent: null });
    expect(item.question).toContain('astronautas');
    for (const leak of ['ana.perez', 'example-customer', '70000001', '1234567019', 'evil.test', 'user:pw'])
      expect(item.question).not.toContain(leak);
    const gapEvents = sink.events.filter((e) => e.event === 'kb_gap_detected');
    expect(gapEvents).toHaveLength(2);
    expect(gapEvents[0]?.properties).toEqual({
      intent: 'unknown',
      locale: 'es',
      channel: 'unknown',
      source: 'auto',
    });
    expect(JSON.stringify(gapEvents)).not.toContain('astronautas');
  });

  it('confident answers and price/status questions are not gaps; capture failures never break search', async () => {
    const h = await createHarness();
    const ok = await h.call('attention', 'search_knowledge', { query: '¿Cuál es la política de reembolso?' });
    expect(ok.data.confirmed).toBe(true);
    await h.call('attention', 'search_knowledge', { query: '¿cuánto cuesta el plan para astronautas?' });
    expect((await h.call('support', 'list_unanswered_questions', {})).data.count).toBe(0);
    h.repos.unansweredQuestions.upsert = async () => {
      throw new Error('db down');
    };
    const r = await h.call('attention', 'search_knowledge', { query: Q });
    expect(r.ok).toBe(true);
    expect(r.data.confirmed).toBe(false);
  });

  it('report_unanswered_question redacts, merges, stores [redacted] when nothing remains; humans resolve via board', async () => {
    const h = await createHarness();
    const rep = await h.call('attention', 'report_unanswered_question', {
      question: '¿Ofrecen garantía extendida para dominios .bo?',
      intent: 'terms_policy',
      channel: 'web_voice',
    });
    expect(rep.data).toMatchObject({ occurrences: 1, redacted: false });
    const again = await h.call('sales', 'report_unanswered_question', {
      question: '¿ofrecen   garantía extendida para dominios .bo?',
    });
    expect(again.data).toMatchObject({ question_id: rep.data.question_id, occurrences: 2 });
    const pii = await h.call('support', 'report_unanswered_question', {
      question: 'ana.perez@example-customer.test +591 70000001',
    });
    expect(pii.data).toMatchObject({ stored_text: '[redacted]', redacted: true });

    // Human action only (board CLI path): there is no MCP tool for it.
    await h.services.analytics.resolveKbGap(rep.data.question_id, 'added_to_kb', 'board:test');
    const open = await h.call('ceo', 'list_unanswered_questions', {});
    expect(open.data.items.map((i: { id: string }) => i.id)).not.toContain(rep.data.question_id);
    const added = await h.call('ceo', 'list_unanswered_questions', { question_status: 'added_to_kb' });
    expect(added.data.items[0]).toMatchObject({
      id: rep.data.question_id,
      intent: 'terms_policy',
      channel: 'web_voice',
    });
    // Asked again after the KB fix → reopened (the fix did not cover it).
    await h.call('sales', 'report_unanswered_question', {
      question: '¿Ofrecen garantía extendida para dominios .bo?',
    });
    expect((await h.repos.unansweredQuestions.get(rep.data.question_id))?.status).toBe('open');
    await expect(
      h.services.analytics.resolveKbGap(rep.data.question_id, 'open' as never, 'board:test'),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    const filtered = await h.call('ceo', 'list_unanswered_questions', { min_occurrences: 3 });
    expect(filtered.data.items.map((i: { id: string }) => i.id)).toEqual([rep.data.question_id]);
  });
});

describe('analytics MCP tools: roles (deny by default) and strict inputs', () => {
  const EXPECTED: Record<string, string[]> = {
    get_funnel_stats: ['ceo', 'finance_supervisor', 'marketing'],
    list_abandoned_quotes: ['ceo', 'finance_supervisor', 'sales'],
    list_unanswered_questions: ['ceo', 'marketing', 'qa', 'support'],
    get_conversation_stats: ['ceo', 'marketing', 'qa', 'support'],
    record_conversation_outcome: ['attention', 'sales', 'support', 'web_attention'],
    report_unanswered_question: ['attention', 'sales', 'support', 'web_attention'],
  };

  it('grants each tool exactly to the approved roles; channel_gateway gets nothing new', () => {
    for (const [tool, roles] of Object.entries(EXPECTED)) {
      expect(AGENT_ROLES.filter((r) => ROLE_TOOLS[r].includes(tool)).sort()).toEqual(roles);
      const def = TOOLS_BY_NAME.get(tool)!;
      expect(def.readOnly).toBe(!tool.startsWith('record_') && !tool.startsWith('report_'));
      expect(def.capabilities).toEqual([def.readOnly ? 'analytics:read' : 'analytics:write']);
    }
    expect([...ROLE_TOOLS.channel_gateway].sort()).toEqual([
      'log_interaction',
      'record_consent',
      'upsert_lead',
    ]);
  });

  it('denied roles get forbidden through the executor', async () => {
    const h = await createHarness();
    for (const [tool, roles] of Object.entries(EXPECTED)) {
      for (const role of AGENT_ROLES.filter((r) => !roles.includes(r))) {
        const r = await h.call(role, tool, {});
        expect({ tool, role, code: r.error?.code }).toEqual({ tool, role, code: 'forbidden' });
      }
    }
  });

  it('rejects out-of-range, unknown and free-text arguments', async () => {
    const h = await createHarness();
    const bad: Array<[string, string, Record<string, unknown>]> = [
      ['ceo', 'get_funnel_stats', { days: 91 }],
      ['ceo', 'get_funnel_stats', { days: 7, amount_minor: 1 }],
      ['sales', 'list_abandoned_quotes', { limit: 51 }],
      ['sales', 'list_abandoned_quotes', { days: 31 }],
      ['sales', 'list_abandoned_quotes', { stage: 'paid' }],
      ['support', 'list_unanswered_questions', { limit: 500 }],
      ['support', 'list_unanswered_questions', { question_status: 'deleted' }],
      ['support', 'get_conversation_stats', { intent: 'gossip' }],
      [
        'attention',
        'record_conversation_outcome',
        { lead_id: 'lead_000001', intent: 'pricing', outcome: 'won' },
      ],
      [
        'attention',
        'record_conversation_outcome',
        { lead_id: 'lead_000001', intent: 'pricing', outcome: 'resolved', summary: 'free text' },
      ],
      ['attention', 'report_unanswered_question', { question: 'x'.repeat(301) }],
      ['attention', 'report_unanswered_question', { question: '' }],
    ];
    for (const [role, tool, args] of bad) {
      const r = await h.call(role as never, tool, args);
      expect({ tool, args, code: r.error?.code }).toEqual({ tool, args, code: 'invalid_input' });
    }
  });
});

describe('privacy: erasure, export and retention of analytics data', () => {
  it('erase-subject deletes conversation insights; export includes them', async () => {
    const h = await createHarness();
    const { leadId } = await quoteAndCharge(h);
    await h.call('support', 'record_conversation_outcome', {
      lead_id: leadId,
      intent: 'purchase',
      outcome: 'resolved',
    });
    expect((await h.services.privacy.exportSubject(leadId)).conversationInsights).toHaveLength(1);
    await h.services.privacy.eraseSubject(leadId);
    expect(await h.repos.insights.listForLead(leadId)).toEqual([]);
  });

  it('purge applies RETENTION_DAYS to insights and KB-gap questions and 90 days to emission dedupe', async () => {
    const h = await createHarness({ analyticsSink: new RecordingAnalyticsSink() });
    const lead = (await h.call('attention', 'upsert_lead', { channel: 'web_chat' })).data.lead_id;
    await h.call('attention', 'record_conversation_outcome', {
      lead_id: lead,
      intent: 'other',
      outcome: 'abandoned',
    });
    await h.call('attention', 'report_unanswered_question', { question: '¿Venden licencias para robots?' });
    await h.repos.analytics.markEmitted('quote_abandoned', 'quo_old', h.clock.now());
    h.clock.advanceHours(24 * 100);
    const recent = await h.call('attention', 'report_unanswered_question', {
      question: '¿Aceptan trueque de cabras?',
    });

    const dry = await h.services.privacy.purge({ dryRun: true });
    expect(dry.analytics).toBeNull();
    const mid = await h.services.privacy.purge({ dryRun: false });
    expect(mid.analytics).toEqual({
      insightsDeleted: 0,
      questionsDeleted: 0,
      webConversationsDeleted: 0,
      emittedDeleted: 1,
    });
    expect(await h.repos.analytics.markEmitted('quote_abandoned', 'quo_old', h.clock.now())).toBe(true);

    h.clock.advanceHours(24 * 300); // > 365 days after the first rows, < 365 after `recent`
    const r = await h.services.privacy.purge({ dryRun: false });
    // The inactive lead itself is erased (its insights go with it) and old questions age out.
    expect(r.leadIds).toContain(lead);
    expect(r.analytics).toMatchObject({ questionsDeleted: 1 });
    expect(await h.repos.insights.list({ from: new Date(0), to: h.clock.now(), limit: 10 })).toEqual([]);
    const left = await h.repos.unansweredQuestions.list({
      status: null,
      seenSince: null,
      minOccurrences: 1,
      limit: 50,
    });
    expect(left.map((q) => q.id)).toEqual([recent.data.question_id]);
  });
});
