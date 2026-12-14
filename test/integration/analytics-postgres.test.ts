import { randomBytes, randomInt } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMemoryRepos } from '../../src/adapters/memory/index.js';
import { createPool, migrate, MIGRATIONS_DIR } from '../../src/adapters/postgres/db.js';
import { createPgRepos, pgTx } from '../../src/adapters/postgres/repos.js';
import type { ConversationInsight, UnansweredQuestion } from '../../src/domain/analytics.js';
import { ManualClock } from '../../src/domain/clock.js';
import type { Repos } from '../../src/ports/repositories.js';
import {
  createHarness,
  type Harness,
  kaiaWebhook,
  paidData,
  quoteAndCharge,
  RecordingAnalyticsSink,
  cancelSubscriptionsOfLead,
  verifyLeadContact,
} from '../helpers/harness.js';

/**
 * Migration 003 and parity of the analytics read models / new tables between the in-memory and the
 * Postgres adapters. Runs only with DATABASE_URL; each run uses a fresh schema (dropped afterwards),
 * and every scenario uses its own random time window so it also holds on a non-empty database.
 */
const DATABASE_URL = process.env.DATABASE_URL;

describe.skipIf(!DATABASE_URL)('analytics on Postgres (integration)', () => {
  const schema = `it_an_${randomBytes(6).toString('hex')}`;
  let admin: pg.Pool;
  let pool: pg.Pool;
  let tmp: string;

  /**
   * Each scenario gets its own 60-day slot after a random start. Slots only move forward: the example
   * KB is published at the first harness's clock time and must already be in force for later ones.
   */
  let slot = randomInt(0, 50);
  const freshClock = () => new ManualClock(new Date(Date.UTC(2031, 0, 1) + slot++ * 60 * 86_400_000));
  const pgRepos = () => createPgRepos(pool, { pool, inTx: false });

  beforeAll(async () => {
    admin = createPool({ connectionString: DATABASE_URL as string, max: 2 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = createPool({ connectionString: DATABASE_URL as string, searchPath: schema, max: 5 });
    tmp = await mkdtemp(join(tmpdir(), 'otp-mig-'));
  });

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin?.end();
    if (tmp) await rm(tmp, { recursive: true, force: true });
  });

  it('003 applies additively on top of a deployed 001 (existing rows untouched) and is re-runnable', async () => {
    await copyFile(join(MIGRATIONS_DIR, '001_init.sql'), join(tmp, '001_init.sql'));
    expect(await migrate(pool, tmp)).toEqual(['001_init.sql']);
    await pool.query(
      `INSERT INTO leads (id, contact_channel, stage, locale, created_at, last_activity_at)
       VALUES ('lead_pre_002', 'web_chat', 'new', 'es', now(), now())`,
    );
    // Later migrations (004+) apply in the same run; 002 and 003 come first, in order.
    expect((await migrate(pool)).slice(0, 2)).toEqual(['002_whatsapp.sql', '003_analytics.sql']);
    expect(await migrate(pool)).toEqual([]);
    // The SQL itself is idempotent too.
    await pool.query(await readFile(join(MIGRATIONS_DIR, '003_analytics.sql'), 'utf8'));
    const lead = await pool.query(`SELECT id, stage FROM leads WHERE id = 'lead_pre_002'`);
    expect(lead.rows).toEqual([{ id: 'lead_pre_002', stage: 'new' }]);
    const tables = await pool.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = $1
         AND table_name IN ('conversation_insights','unanswered_questions','analytics_emitted') ORDER BY 1`,
      [schema],
    );
    expect(tables.rows.map((r) => r.table_name)).toEqual([
      'analytics_emitted',
      'conversation_insights',
      'unanswered_questions',
    ]);
    // No free-text column in conversation_insights; no person link in unanswered_questions.
    const cols = async (t: string) =>
      (
        await pool.query(
          `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2`,
          [schema, t],
        )
      ).rows.map((r) => r.column_name as string);
    expect(await cols('conversation_insights')).not.toEqual(expect.arrayContaining(['summary']));
    expect(await cols('unanswered_questions')).not.toContain('lead_id');
    expect(await cols('unanswered_questions')).not.toContain('thread_id');
    await expect(
      pool.query(
        `INSERT INTO conversation_insights (id, lead_id, channel, locale, intent, outcome, recorded_by, recorded_at, recorded_day)
         VALUES ('cin_bad', 'lead_pre_002', 'web_chat', 'es', 'gossip', 'resolved', 't', now(), current_date)`,
      ),
    ).rejects.toThrow(/check constraint/);
  });

  async function seed(h: Harness) {
    const a = await quoteAndCharge(h);
    h.clock.advanceMs(10 * 60_000);
    const data = await paidData(h, a.quoteId);
    await h.services.paymentEvents.ingest(
      kaiaWebhook({
        eventId: `evt_an_${randomBytes(6).toString('hex')}`,
        type: 'charge.paid',
        data,
        at: h.clock.now(),
      }),
    );
    await h.services.paymentEvents.processPending();
    await h.call('sales', 'confirm_provisioning_data', {
      order_id: a.orderId,
      values: { domain: 'example-customer.test', adminEmail: 'admin@example-customer.test' },
      read_back_values: { domain: 'example-customer.test', adminEmail: 'admin@example-customer.test' },
    });
    await quoteAndCharge(h); // QR issued, never paid
    const lead = await h.call('sales', 'upsert_lead', { channel: 'web_chat' });
    await verifyLeadContact(h, lead.data.lead_id, 'sales');
    await h.call('sales', 'create_quote', {
      lead_id: lead.data.lead_id,
      product_type: 'workspace',
      sku: 'ws-starter',
      quantity: 1,
      term_months: 12,
      facts: { domain: 'example-customer.test' },
    });
    h.clock.advanceHours(25);
  }

  /** Strips ids/timestamps that legitimately differ between adapters (sequential vs uuid ids). */
  const comparableFunnel = (d: Record<string, unknown>) => ({ ...d, window: undefined });
  const comparableAbandoned = (d: { items: Array<Record<string, unknown>> }) =>
    d.items
      .map(({ quote_id: _q, order_id: _o, lead_id: _l, ...rest }) => rest)
      .sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)));

  it('funnel stats, abandoned list and sweep give the same results as the memory adapter on the same seed', async () => {
    const start = freshClock().now();
    const mem = await createHarness({
      clock: new ManualClock(start),
      analyticsSink: new RecordingAnalyticsSink(),
    });
    const pgSink = new RecordingAnalyticsSink();
    const pgH = await createHarness({
      repos: pgRepos(),
      tx: pgTx(pool),
      clock: new ManualClock(start),
      analyticsSink: pgSink,
    });
    await seed(mem);
    await seed(pgH);

    for (const role of ['ceo', 'marketing'] as const) {
      for (const args of [
        { days: 7 },
        { days: 7, channel: 'web_chat' },
        { days: 2, product_type: 'workspace' },
      ]) {
        const m = await mem.call(role, 'get_funnel_stats', args);
        const p = await pgH.call(role, 'get_funnel_stats', args);
        expect(p.ok).toBe(true);
        expect(comparableFunnel(p.data)).toEqual(comparableFunnel(m.data));
      }
    }
    const pf = await pgH.call('ceo', 'get_funnel_stats', { days: 7 });
    expect(pf.data.steps.map((s: { count: number }) => s.count)).toEqual([2, 3, 2, 2, 1, 1]);
    expect(pf.data.abandoned).toEqual({
      quote_expired_unpaid: 2,
      quoted_only: 1,
      qr_issued: 1,
      qr_expired_unpaid: 1,
    });
    expect(pf.data.quote_to_payment_minutes).toEqual({ median: 10, p90: 10, samples: 1 });

    for (const args of [{}, { stage: 'qr_issued' }, { stage: 'quoted_only' }, { days: 1 }]) {
      const m = await mem.call('sales', 'list_abandoned_quotes', args);
      const p = await pgH.call('sales', 'list_abandoned_quotes', args);
      expect(comparableAbandoned(p.data)).toEqual(comparableAbandoned(m.data));
    }

    expect(await pgH.services.abandonmentSweep.run()).toEqual(await mem.services.abandonmentSweep.run());
    expect(await pgH.services.abandonmentSweep.run()).toEqual({ quotes: 0, charges: 0 });
    expect(pgSink.names().filter((n) => n.endsWith('_abandoned'))).toHaveLength(3);
  });

  async function exerciseTables(
    repos: Repos,
    clock: ManualClock,
    leadId: string,
    threadId: string,
    hash: string,
  ) {
    const out: unknown[] = [];
    const day = () => clock.now().toISOString().slice(0, 10);
    const insight = (id: string, over: Partial<ConversationInsight> = {}): ConversationInsight => ({
      id,
      threadId,
      leadId,
      channel: 'whatsapp',
      locale: 'es',
      intent: 'pricing',
      outcome: 'resolved',
      kbGap: false,
      recordedBy: 'agent-t',
      recordedAt: clock.now(),
      recordedDay: day(),
      ...over,
    });
    const strip = (i: ConversationInsight) => ({ ...i, id: undefined });
    out.push(strip((await repos.insights.insertOnce(insight(`cin_a_${leadId}`))).insight));
    const dup = await repos.insights.insertOnce(insight(`cin_b_${leadId}`));
    out.push(dup.duplicate, dup.insight.id === `cin_a_${leadId}`);
    out.push((await repos.insights.insertOnce(insight(`cin_c_${leadId}`, { threadId: null }))).duplicate);
    out.push((await repos.insights.insertOnce(insight(`cin_d_${leadId}`, { threadId: null }))).duplicate);
    out.push(
      (await repos.insights.insertOnce(insight(`cin_e_${leadId}`, { outcome: 'escalated', kbGap: true })))
        .duplicate,
    );
    const from = new Date(clock.now().getTime() - 1000);
    const to = new Date(clock.now().getTime() + 1000);
    out.push(
      (await repos.insights.list({ from, to, limit: 50 })).filter((i) => i.leadId === leadId).map(strip),
    );
    out.push(
      (await repos.insights.list({ from, to, intent: 'pricing', channel: 'web_chat', limit: 50 })).length,
    );

    const q = (id: string, over: Partial<UnansweredQuestion> = {}): UnansweredQuestion => ({
      id,
      questionHash: hash,
      question: '¿Venden licencias para robots?',
      locale: 'es',
      channel: null,
      intent: null,
      status: 'open',
      occurrences: 1,
      firstSeenAt: clock.now(),
      lastSeenAt: clock.now(),
      bestScore: 0.12,
      resolvedBy: null,
      resolvedAt: null,
      ...over,
    });
    const stripQ = (x: UnansweredQuestion | null) => (x ? { ...x, id: undefined } : null);
    const first = await repos.unansweredQuestions.upsert(q(`unq_a_${hash}`));
    clock.advanceMs(60_000);
    const second = await repos.unansweredQuestions.upsert(
      q(`unq_b_${hash}`, { lastSeenAt: clock.now(), bestScore: 0.2, intent: 'other', channel: 'web_voice' }),
    );
    out.push(stripQ(first), stripQ(second), second.id === first.id);
    out.push(
      stripQ(await repos.unansweredQuestions.upsert(q(`unq_c_${hash}`, { locale: 'en', bestScore: null }))),
    );
    await repos.unansweredQuestions.setStatus(first.id, 'added_to_kb', 'board:t', clock.now());
    out.push(stripQ(await repos.unansweredQuestions.get(first.id)));
    out.push(stripQ(await repos.unansweredQuestions.upsert(q(`unq_d_${hash}`, { bestScore: null }))));
    const listed = await repos.unansweredQuestions.list({
      status: 'open',
      seenSince: from,
      minOccurrences: 3,
      limit: 50,
    });
    out.push(listed.filter((x) => x.questionHash === hash).map(stripQ));

    const ref = `quo_${hash.slice(0, 12)}`;
    out.push(await repos.analytics.markEmitted('quote_abandoned', ref, clock.now()));
    out.push(await repos.analytics.markEmitted('quote_abandoned', ref, clock.now()));
    out.push(await repos.analytics.markEmitted('qr_abandoned', ref, clock.now()));
    return out;
  }

  it('repository parity for conversation_insights, unanswered_questions and analytics_emitted', async () => {
    const clock = freshClock();
    const hash = randomBytes(32).toString('hex');
    const run = async (repos: Repos) => {
      const leadId = `lead_par_${randomBytes(4).toString('hex')}`;
      const threadId = `thr_par_${randomBytes(4).toString('hex')}`;
      await repos.leads.insert({
        id: leadId,
        displayName: null,
        contactChannel: 'whatsapp',
        contactHandle: null,
        stage: 'new',
        locale: 'es',
        createdAt: clock.now(),
        lastActivityAt: clock.now(),
      });
      await repos.threads.insert({
        id: threadId,
        leadId,
        channel: 'whatsapp',
        initiatedBy: 'customer',
        lastInboundAt: null,
        createdAt: clock.now(),
      });
      const c = new ManualClock(clock.now());
      const out = await exerciseTables(repos, c, leadId, threadId, hash);
      return JSON.parse(JSON.stringify(out).replaceAll(leadId, 'LEAD').replaceAll(threadId, 'THREAD'));
    };
    const m = await run(createMemoryRepos());
    const p = await run(pgRepos());
    expect(p).toEqual(m);
  });

  it('erasure deletes insights before threads/lead (FK order) and retention purges by age', async () => {
    const h = await createHarness({ repos: pgRepos(), tx: pgTx(pool), clock: freshClock() });
    const { leadId } = await quoteAndCharge(h);
    const thread = (await h.repos.threads.listForLead(leadId))[0]!;
    const r = await h.call('support', 'record_conversation_outcome', {
      lead_id: leadId,
      thread_id: thread.id,
      intent: 'purchase',
      outcome: 'resolved',
    });
    expect(r.ok).toBe(true);
    await cancelSubscriptionsOfLead(h, leadId);
    await h.services.privacy.eraseSubject(leadId);
    expect(await h.repos.insights.listForLead(leadId)).toEqual([]);

    const old = await h.call('attention', 'report_unanswered_question', {
      question: `¿Pregunta antigua ${randomBytes(3).toString('hex')}?`,
    });
    const repos = h.repos;
    expect(
      await repos.unansweredQuestions.deleteNotSeenSince(new Date(h.clock.now().getTime() + 1)),
    ).toBeGreaterThan(0);
    expect(await repos.unansweredQuestions.get(old.data.question_id)).toBeNull();
    await repos.analytics.markEmitted('qr_abandoned', `chg_old_${schema}`, h.clock.now());
    expect(await repos.analytics.purgeEmittedBefore(new Date(h.clock.now().getTime() + 1))).toBeGreaterThan(
      0,
    );
  });
});
