import { randomBytes, randomInt } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMemoryRepos } from '../../src/adapters/memory/index.js';
import { createPool, migrate, MIGRATIONS_DIR } from '../../src/adapters/postgres/db.js';
import { createPgRepos, pgTx } from '../../src/adapters/postgres/repos.js';
import { generateHandoffToken } from '../../src/application/handoff-service.js';
import { subjectKeyFor } from '../../src/application/web-conversation-service.js';
import { ManualClock } from '../../src/domain/clock.js';
import type { HandoffLink, Lead, Thread, WebConversationRecord } from '../../src/domain/model.js';
import { hashHandoffToken } from '../../src/domain/web-agent.js';
import type { Repos } from '../../src/ports/repositories.js';
import {
  createHarness,
  deliverWa,
  elPostCall,
  quoteAndCharge,
  signedEl,
  TEST_SUBJECT_PEPPER,
  waInbound,
} from '../helpers/harness.js';

/**
 * Migration 004, the atomic single use of handoff tokens under concurrency and parity of the web
 * conversation / handoff read paths between the in-memory and Postgres adapters. Runs only with
 * DATABASE_URL, in a fresh schema dropped afterwards; ids and time windows are random per run.
 */
const DATABASE_URL = process.env.DATABASE_URL;

describe.skipIf(!DATABASE_URL)('handoff + web voice on Postgres (integration)', () => {
  const schema = `it_hv_${randomBytes(6).toString('hex')}`;
  const run = randomBytes(4).toString('hex');
  let admin: pg.Pool;
  let pool: pg.Pool;
  let tmp: string;
  const pgRepos = () => createPgRepos(pool, { pool, inTx: false });
  let slot = randomInt(0, 50);
  /** Each scenario: its own 60-day slot (moving forward), so it holds on a non-empty schema too. */
  const freshStart = () => new Date(Date.UTC(2032, 0, 1) + slot++ * 60 * 86_400_000);

  beforeAll(async () => {
    admin = createPool({ connectionString: DATABASE_URL as string, max: 2 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = createPool({ connectionString: DATABASE_URL as string, searchPath: schema, max: 12 });
    tmp = await mkdtemp(join(tmpdir(), 'otp-mig4-'));
  });

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin?.end();
    if (tmp) await rm(tmp, { recursive: true, force: true });
  });

  async function leadAndThread(repos: Repos, at: Date, n: string): Promise<{ lead: Lead; thread: Thread }> {
    const lead: Lead = {
      id: `lead_${run}_${n}`,
      displayName: null,
      contactChannel: 'whatsapp',
      contactHandle: null,
      stage: 'new',
      locale: 'es',
      createdAt: at,
      lastActivityAt: at,
    };
    const thread: Thread = {
      id: `thr_${run}_${n}`,
      leadId: lead.id,
      channel: 'whatsapp',
      initiatedBy: 'customer',
      lastInboundAt: at,
      createdAt: at,
    };
    await repos.leads.insert(lead);
    await repos.threads.insert(thread);
    return { lead, thread };
  }

  const link = (o: {
    id: string;
    leadId: string;
    threadId: string;
    at: Date;
    token: string;
  }): HandoffLink => ({
    id: o.id,
    tokenHash: hashHandoffToken(o.token),
    leadId: o.leadId,
    threadId: o.threadId,
    reason: 'quote',
    createdBy: 'agent-attention',
    createdAt: o.at,
    expiresAt: new Date(o.at.getTime() + 24 * 3_600_000),
    consumedAt: null,
    consumedBy: null,
    revokedAt: null,
  });

  it('004 applies additively on top of 001–003 (existing rows untouched), is re-runnable and allows web_attention', async () => {
    for (const f of ['001_init.sql', '002_whatsapp.sql', '003_analytics.sql'])
      await copyFile(join(MIGRATIONS_DIR, f), join(tmp, f));
    expect(await migrate(pool, tmp)).toEqual(['001_init.sql', '002_whatsapp.sql', '003_analytics.sql']);
    await pool.query(
      `INSERT INTO agents (agent_id, name, role, token_hash, active, created_at)
       VALUES ('agent_pre_004', 'pre', 'attention', $1, true, now())`,
      ['a'.repeat(64)],
    );
    await expect(
      pool.query(
        `INSERT INTO agents (agent_id, name, role, token_hash, active, created_at)
         VALUES ('agent_web_early', 'w', 'web_attention', $1, true, now())`,
        ['b'.repeat(64)],
      ),
    ).rejects.toThrow(/agents_role_check/);
    await copyFile(join(MIGRATIONS_DIR, '004_handoff_voice.sql'), join(tmp, '004_handoff_voice.sql'));
    expect(await migrate(pool, tmp)).toEqual(['004_handoff_voice.sql']);
    expect(await migrate(pool, tmp)).toEqual([]);
    // Later migrations (005 customer accounts, 006 invoice billing identity, 007 SIAT invoicing, 008/009
    // reseller provider) apply on top; the rest of this file uses the full schema.
    expect(await migrate(pool)).toEqual([
      '005_customer_accounts.sql',
      '006_invoice_billing_identity.sql',
      '007_siat_invoicing.sql',
      '008_rc_balance.sql',
      '009_rc_limits.sql',
      '010_order_notices.sql',
      '011_order_contacts.sql',
      '012_workspace_setups.sql',
      '013_web_resume.sql',
      '014_contact_verifications.sql',
      '015_discount_codes.sql',
      '016_discount_step.sql',
    ]);
    expect(await migrate(pool)).toEqual([]);
    await pool.query(await readFile(join(MIGRATIONS_DIR, '004_handoff_voice.sql'), 'utf8'));
    expect((await pool.query(`SELECT role FROM agents WHERE agent_id = 'agent_pre_004'`)).rows).toEqual([
      { role: 'attention' },
    ]);
    const repos = pgRepos();
    await repos.agents.insert({
      agentId: `agent_web_${run}`,
      name: 'web',
      role: 'web_attention',
      tokenHash: 'c'.repeat(64),
      active: true,
      createdAt: new Date(),
    });
    expect((await repos.agents.get(`agent_web_${run}`))?.role).toBe('web_attention');
    await expect(
      pool.query(
        `INSERT INTO agents (agent_id, name, role, token_hash, active, created_at) VALUES ('x', 'x', 'root', $1, true, now())`,
        ['d'.repeat(64)],
      ),
    ).rejects.toThrow(/agents_role_check/);
    // No transcript / summary / audio column exists on web_conversations.
    const cols = await pool.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'web_conversations'`,
      [schema],
    );
    expect(cols.rows.map((r) => r.column_name).sort()).toEqual([
      'call_successful',
      'channel',
      'conversation_id',
      'duration_secs',
      'handoff_id',
      'lead_id',
      'recorded_at',
      'started_at',
      'subject_key',
    ]);
  });

  it('concurrent double consume: exactly one wins; expired and revoked never consume', async () => {
    const repos = pgRepos();
    const at = freshStart();
    const { lead, thread } = await leadAndThread(repos, at, 'race');
    const token = generateHandoffToken();
    await repos.handoffs.insert(
      link({ id: `hof_${run}_race`, leadId: lead.id, threadId: thread.id, at, token }),
    );
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        // Separate pool clients: real concurrent UPDATEs racing on the same row.
        createPgRepos(pool, { pool, inTx: false }).handoffs.consume(
          hashHandoffToken(token),
          `agent-${i}`,
          at,
        ),
      ),
    );
    const winners = results.filter((r) => r !== null);
    expect(winners).toHaveLength(1);
    expect(winners[0]).toMatchObject({ id: `hof_${run}_race`, consumedAt: at });

    const t2 = generateHandoffToken();
    await repos.handoffs.insert(
      link({ id: `hof_${run}_exp`, leadId: lead.id, threadId: thread.id, at, token: t2 }),
    );
    expect(
      await repos.handoffs.consume(hashHandoffToken(t2), 'a', new Date(at.getTime() + 24 * 3_600_000)),
    ).toBeNull();
    expect(await repos.handoffs.revokeOpenForThread(thread.id, at)).toBe(1);
    expect(await repos.handoffs.consume(hashHandoffToken(t2), 'a', at)).toBeNull();
    // Duplicate token hash is a safe conflict.
    await expect(
      repos.handoffs.insert(link({ id: `hof_${run}_dup`, leadId: lead.id, threadId: thread.id, at, token })),
    ).rejects.toMatchObject({ code: 'conflict' });
  });

  it('concurrent create_handoff_link on one thread: at most one open link remains (lead row lock)', async () => {
    const h = await createHarness({
      repos: pgRepos(),
      tx: pgTx(pool),
      clock: new ManualClock(freshStart()),
      seedKb: false,
      whatsapp: true,
    });
    const waId = `1555${String(randomInt(0, 1e7)).padStart(7, '0')}`;
    await deliverWa(h, waInbound({ at: h.clock.now(), text: 'hola', from: waId }));
    const lead = (await h.repos.leads.findByContact('whatsapp', `+${waId}`))!;
    const thread = (await h.repos.threads.listForLead(lead.id))[0]!;
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        h.call('attention', 'create_handoff_link', { thread_id: thread.id, reason: 'quote' }),
      ),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(5);
    expect(results.filter((r) => !r.ok).every((r) => r.error.code === 'rate_limited')).toBe(true);
    const links = await h.repos.handoffs.listForLead(lead.id);
    expect(links).toHaveLength(5);
    expect(links.filter((l) => l.consumedAt === null && l.revokedAt === null)).toHaveLength(1);
  });

  it('parity memory vs Postgres: handoffs, links, usage by La Paz day, subjects, first start, marketing counts', async () => {
    const mem = createMemoryRepos();
    const pgr = pgRepos();
    const start = freshStart();
    const day = (d: number, h: number) => new Date(start.getTime() + d * 86_400_000 + h * 3_600_000);
    const subject = subjectKeyFor(TEST_SUBJECT_PEPPER, `sid_${run}_parity_0001`);
    const outputs: unknown[] = [];
    for (const repos of [mem, pgr]) {
      const { lead, thread } = await leadAndThread(repos, start, 'par');
      const tokens = [generateHandoffToken(), generateHandoffToken(), generateHandoffToken()];
      for (const [i, tk] of tokens.entries())
        await repos.handoffs.insert(
          link({ id: `hof_${run}_par_${i}`, leadId: lead.id, threadId: thread.id, at: day(i, 1), token: tk }),
        );
      await repos.handoffs.consume(hashHandoffToken(tokens[2] as string), 'w', day(2, 2));
      await repos.webConversations.upsertLink({
        correlationId: `conv_${run}_par_1`,
        leadId: lead.id,
        handoffId: null,
        firstSeenAt: day(0, 1),
      });
      await repos.webConversations.upsertLink({
        correlationId: `conv_${run}_par_1`,
        leadId: lead.id,
        handoffId: `hof_${run}_par_2`,
        firstSeenAt: day(0, 2),
      });
      await repos.webConversations.upsertLink({
        correlationId: `conv_${run}_par_1`,
        leadId: lead.id,
        handoffId: `hof_${run}_par_1`,
        firstSeenAt: day(0, 3),
      });
      const rows: WebConversationRecord[] = [
        // 03:30 UTC = previous La Paz day; 04:00 UTC = this La Paz day.
        { id: 'a', h: 3.5, d: 1, ch: 'web_voice', s: 125 },
        { id: 'b', h: 4, d: 1, ch: 'web_voice', s: 61 },
        { id: 'c', h: 15, d: 1, ch: 'web_chat', s: 900 },
        { id: 'e', h: 16, d: 3, ch: 'web_voice', s: 480 },
      ].map((r) => ({
        conversationId: `conv_${run}_par_${r.id}`,
        channel: r.ch as WebConversationRecord['channel'],
        startedAt: day(r.d, r.h),
        durationSecs: r.s,
        leadId: r.id === 'e' ? lead.id : null,
        handoffId: null,
        subjectKey: r.id === 'c' ? null : subject,
        callSuccessful: 'success' as const,
        recordedAt: day(r.d, r.h),
      }));
      for (const r of rows) expect(await repos.webConversations.insertIfNew(r)).toBe(true);
      expect(await repos.webConversations.insertIfNew(rows[0] as WebConversationRecord)).toBe(false);
      const window = { from: start, to: day(10, 0) };
      outputs.push({
        created: await repos.handoffs.countCreated(window.from, window.to),
        consumed: await repos.handoffs.countConsumed(window.from, window.to),
        recent: await repos.handoffs.countCreatedForThreadSince(thread.id, day(0, 1)),
        link: await repos.webConversations.getLink(`conv_${run}_par_1`),
        usage: await repos.webConversations.usageByDay(window.from, window.to),
        list: (await repos.webConversations.list({ ...window, limit: 10 })).map((c) => c.conversationId),
        first: (await repos.webConversations.firstStartedAt('web_voice'))?.getTime() ?? null,
        subjectDay1: await repos.webConversations.countForSubject({
          subjectKey: subject,
          channel: 'web_voice',
          from: day(1, 4),
          to: day(2, 4),
        }),
        marketing: await repos.outbox.countMarketingSentWithoutBoard(window.from, window.to),
        billed: await repos.whatsappMessages.countBilledAsMarketing(window.from, window.to),
        inboundThreads: await repos.whatsappMessages.countInboundThreads(window.from, window.to),
        byLead: (await repos.webConversations.listForLead(lead.id)).map((c) => c.conversationId),
      });
      await repos.webConversations.unlinkLead(lead.id);
      await repos.handoffs.deleteForLead(lead.id);
      outputs.push({
        afterErase: {
          link: await repos.webConversations.getLink(`conv_${run}_par_1`),
          byLead: await repos.webConversations.listForLead(lead.id),
          handoffs: await repos.handoffs.listForLead(lead.id),
          row: (await repos.webConversations.get(`conv_${run}_par_e`))?.leadId,
          // Retention: rows a, b, c started before day 2.
          purged: await repos.webConversations.deleteStartedBefore(day(2, 0)),
        },
      });
    }
    const [memOut, memErase, pgOut, pgErase] = outputs as Array<Record<string, unknown>>;
    expect(pgOut).toEqual(memOut);
    expect(pgErase).toEqual(memErase);
    expect(memOut).toMatchObject({ created: 3, consumed: 1, recent: 2, subjectDay1: 1 });
    expect((memOut!.link as { handoffId: string }).handoffId).toBe(`hof_${run}_par_2`);
    expect((memOut!.usage as unknown[]).length).toBe(4);
  });

  it('erasure on Postgres respects the FK chain (web conversation → handoff → thread) and keeps usage rows', async () => {
    const h = await createHarness({
      repos: pgRepos(),
      tx: pgTx(pool),
      clock: new ManualClock(freshStart()),
      seedKb: false,
      whatsapp: true,
      web: { elevenlabs: true },
    });
    const waId = `1555${String(randomInt(0, 1e7)).padStart(7, '0')}`;
    await deliverWa(h, waInbound({ at: h.clock.now(), text: 'hola', from: waId }));
    const lead = (await h.repos.leads.findByContact('whatsapp', `+${waId}`))!;
    const thread = (await h.repos.threads.listForLead(lead.id))[0]!;
    const issued = await h.call('attention', 'create_handoff_link', {
      thread_id: thread.id,
      reason: 'long_support',
    });
    const token = new URL(issued.data.url as string).searchParams.get('h') as string;
    const cid = `conv_${run}_erase`;
    const resumed = await h.executor.execute(
      { agentId: 'w', role: 'web_attention' },
      'resume_handoff',
      { token },
      'x:1',
      cid,
    );
    expect(resumed.ok).toBe(true);
    const p = elPostCall({ conversationId: cid, startedAt: h.clock.now(), durationSecs: 90 });
    expect(
      (await h.services.webConversations.ingestPostCall(signedEl(p, { at: h.clock.now() }))).status,
    ).toBe(200);
    expect(await h.repos.webConversations.get(cid)).toMatchObject({
      leadId: lead.id,
      handoffId: issued.data.handoff_id,
    });
    await h.services.privacy.eraseSubject(lead.id);
    expect(await h.repos.leads.get(lead.id)).toBeNull();
    expect(await h.repos.webConversations.get(cid)).toMatchObject({
      leadId: null,
      handoffId: null,
      durationSecs: 90,
    });
    expect(await h.repos.webConversations.getLink(cid)).toBeNull();
    expect(await h.repos.handoffs.get(issued.data.handoff_id as string)).toBeNull();
  });

  it('end-to-end on Postgres: webhook usage row + CRM note; channel usage equals the in-memory report', async () => {
    // Its own empty schema: the report reads "first voice call ever", which other scenarios would move.
    const e2eSchema = `${schema}_e2e`;
    await admin.query(`CREATE SCHEMA ${e2eSchema}`);
    const e2ePool = createPool({ connectionString: DATABASE_URL as string, searchPath: e2eSchema, max: 5 });
    try {
      await migrate(e2ePool);
      await endToEnd(e2ePool);
    } finally {
      await e2ePool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${e2eSchema} CASCADE`);
    }
  });

  async function endToEnd(db: pg.Pool) {
    const clockStart = freshStart();
    const reports: unknown[] = [];
    for (const backend of ['memory', 'postgres'] as const) {
      const h = await createHarness({
        ...(backend === 'postgres'
          ? { repos: createPgRepos(db, { pool: db, inTx: false }), tx: pgTx(db) }
          : {}),
        clock: new ManualClock(clockStart),
        seedKb: false,
        web: { elevenlabs: true },
      });
      const lead = (await h.call('web_attention', 'upsert_lead', { channel: 'web_voice' })).data
        .lead_id as string;
      const cid = `conv_${run}_${backend}_e2e`;
      await h.services.handoffs.linkConversation({ agentId: 'w', role: 'web_attention' }, cid, lead);
      for (const [i, secs] of [125, 300, 61].entries()) {
        const p = elPostCall({
          conversationId: i === 0 ? cid : `conv_${run}_${backend}_${i}`,
          startedAt: new Date(clockStart.getTime() - (i + 1) * 3_600_000),
          durationSecs: secs,
          mode: i === 2 ? 'chat' : 'voice',
        });
        expect(
          (await h.services.webConversations.ingestPostCall(signedEl(p, { at: h.clock.now() }))).status,
        ).toBe(200);
      }
      const notes = (await h.repos.interactions.listForLead(lead)).filter(
        (n) => n.direction === 'internal_note',
      );
      expect(notes).toHaveLength(1);
      const r = (await h.call('ceo', 'get_channel_usage', {})).data as Record<string, unknown>;
      reports.push({ voice: r.voice, handoff: r.handoff, last7: r.last_7_days, alarms: r.alarms });
      const status = await h.services.webConversations.status(`sid_${run}_e2e_00001`);
      expect(status.chat_enabled).toBe(true);
    }
    expect(reports[1]).toEqual(reports[0]);
  }

  it('013: web_resume links need neither thread nor customer; other reasons still do; mint → resume on Postgres', async () => {
    const at = freshStart();
    const repos = pgRepos();
    const { lead } = await leadAndThread(repos, at, 'wr');
    await expect(
      pool.query(
        `INSERT INTO handoff_links (id, token_hash, lead_id, reason, created_by, created_at, expires_at)
         VALUES ($1, $2, $3, 'quote', 'a', $4, $5)`,
        [`hof_${run}_wrbad`, 'f'.repeat(64), lead.id, at, new Date(at.getTime() + 60_000)],
      ),
    ).rejects.toThrow(/handoff_links_scope_check/);
    await expect(
      pool.query(
        `INSERT INTO handoff_links (id, token_hash, lead_id, thread_id, reason, created_by, created_at, expires_at)
         VALUES ($1, $2, $3, $4, 'not_a_reason', 'a', $5, $6)`,
        [`hof_${run}_wrbad2`, 'd'.repeat(64), lead.id, `thr_${run}_wr`, at, new Date(at.getTime() + 60_000)],
      ),
    ).rejects.toThrow(/handoff_links_reason_check/);

    const h = await createHarness({
      repos,
      tx: pgTx(pool),
      clock: new ManualClock(at),
      web: { elevenlabs: true },
    });
    const q = await quoteAndCharge(h, { lead: { channel: 'email', handle: `wr_${run}@example.com` } });
    expect(q.charge.ok).toBe(true);
    const cid = `conv_${run}_wr_old`;
    await h.services.handoffs.linkConversation({ agentId: 'w', role: 'web_attention' }, cid, q.leadId);
    const first = await h.services.handoffs.createWebResumeLink(cid);
    const second = await h.services.handoffs.createWebResumeLink(cid);
    expect(second.status).toBe('ok');
    const links = (await repos.handoffs.listForLead(q.leadId)).filter((l) => l.reason === 'web_resume');
    expect(links).toHaveLength(2);
    expect(links.filter((l) => l.revokedAt === null)).toHaveLength(1);
    expect(
      await repos.handoffs.countCreatedForLeadSince(q.leadId, 'web_resume', new Date(at.getTime() - 1)),
    ).toBe(2);
    if (first.status !== 'ok' || second.status !== 'ok') throw new Error('expected tokens');
    const web = { agentId: 'agent-web', role: 'web_attention' as const };
    const fresh = `conv_${run}_wr_new`;
    expect((await h.executor.execute(web, 'resume_handoff', { token: first.token }, 'c:1', fresh)).ok).toBe(
      false,
    );
    const ok = await h.executor.execute(web, 'resume_handoff', { token: second.token }, 'c:2', fresh);
    expect(ok.ok).toBe(true);
    expect((await repos.webConversations.getLink(fresh))?.leadId).toBe(q.leadId);
    expect((await h.services.webConversations.paymentStatus(fresh)).view).toEqual({
      status: 'awaiting_payment',
      domain: 'example-customer.test',
    });
  });
});
