import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool, migrate } from '../../src/adapters/postgres/db.js';
import { PgPriceTable } from '../../src/adapters/postgres/price-table.js';
import { createPgRepos, pgTx } from '../../src/adapters/postgres/repos.js';
import {
  createHarness,
  deliverWa,
  kaiaWebhook,
  paidData,
  quoteAndCharge,
  signedWa,
  waInbound,
  waStatus,
  type Harness,
  cancelSubscriptionsOfLead,
} from '../helpers/harness.js';

/**
 * Integration tests against Postgres + pgvector. They run only when DATABASE_URL is set (CI uses the
 * pgvector/pgvector:pg17 service container). Each run uses a fresh schema that is dropped afterwards.
 */
const DATABASE_URL = process.env.DATABASE_URL;

describe.skipIf(!DATABASE_URL)('Postgres adapters (integration)', () => {
  const schema = `it_${randomBytes(6).toString('hex')}`;
  let admin: pg.Pool;
  let pool: pg.Pool;

  async function pgHarness(opts: { whatsapp?: boolean } = {}): Promise<Harness> {
    return createHarness({
      repos: createPgRepos(pool, { pool, inTx: false }),
      tx: pgTx(pool),
      whatsapp: opts.whatsapp,
    });
  }
  /** Fictitious +1 555 numbers, unique per test (the schema is shared by all tests of the run). */
  const fakeWaId = () => `1555${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}`;

  beforeAll(async () => {
    admin = createPool({ connectionString: DATABASE_URL as string, max: 2 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = createPool({ connectionString: DATABASE_URL as string, searchPath: schema, max: 5 });
    const applied = await migrate(pool);
    expect(applied).toContain('001_init.sql');
  });

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin?.end();
  });

  it('migrations are idempotent', async () => {
    expect(await migrate(pool)).toEqual([]);
  });

  it('ledger rejects UPDATE, DELETE and TRUNCATE at the database level', async () => {
    const repos = createPgRepos(pool, { pool, inTx: false });
    const e = await repos.ledger.append(
      {
        kind: 'reversal',
        orderId: null,
        amountMinor: 0,
        currency: 'BOB',
        refs: { paymentProvider: 'test' },
        reversesEntryId: null,
        memo: 'probe',
        createdBy: 'test',
      },
      new Date(),
    );
    await expect(
      pool.query('UPDATE ledger_entries SET amount_minor = 1 WHERE id = $1', [e.id]),
    ).rejects.toThrow(/append-only/);
    await expect(pool.query('DELETE FROM ledger_entries WHERE id = $1', [e.id])).rejects.toThrow(
      /append-only/,
    );
    await expect(pool.query('TRUNCATE ledger_entries')).rejects.toThrow(/append-only/);
    expect((await repos.ledgerReader.get(e.id))?.amountMinor).toBe(0);
  });

  it('full money path with Postgres repositories (webhook → paid → gross ledger → active)', async () => {
    const h = await pgHarness();
    const { orderId, quoteId } = await quoteAndCharge(h);
    expect((await h.repos.orders.get(orderId))?.state).toBe('charge_issued');
    const data = await paidData(h, quoteId);
    const ev = kaiaWebhook({ eventId: `evt_it_${schema}`, type: 'charge.paid', data, at: h.clock.now() });
    expect((await h.services.paymentEvents.ingest(ev)).accepted).toBe(true);
    expect(await h.services.paymentEvents.ingest(ev)).toMatchObject({ duplicate: true });
    await h.services.paymentEvents.processPending();
    expect((await h.repos.orders.get(orderId))?.state).toBe('paid');
    const pay = await h.repos.ledgerReader.findPaymentForCharge('kaia-pay', data.chargeId as string);
    expect(pay?.amountMinor).toBe(19115);
    expect(pay?.refs.status).toBe('paid');

    const conf = await h.call('sales', 'confirm_provisioning_data', {
      order_id: orderId,
      values: { domain: 'example-customer.test', adminEmail: 'admin@example-customer.test' },
      read_back_values: { domain: 'example-customer.test', adminEmail: 'admin@example-customer.test' },
    });
    expect(conf.data.state).toBe('active');
  });

  it('one charge per quote is enforced by a unique constraint', async () => {
    const h = await pgHarness();
    const { quoteId } = await quoteAndCharge(h);
    const existing = await h.repos.charges.getByQuote(quoteId);
    await expect(
      h.repos.charges.insert({ ...existing!, id: `chg_dup_${schema}`, idempotencyKey: `dup-${schema}` }),
    ).rejects.toMatchObject({ code: 'conflict' });
  });

  it('payment ledger entries are unique per charge (DB index), even across event ids', async () => {
    const h = await pgHarness();
    const { quoteId } = await quoteAndCharge(h);
    const data = await paidData(h, quoteId);
    for (const id of ['a', 'b']) {
      await h.services.paymentEvents.ingest(
        kaiaWebhook({ eventId: `evt_u${id}_${schema}`, type: 'charge.paid', data, at: h.clock.now() }),
      );
    }
    await h.services.paymentEvents.processPending();
    const all = (await h.repos.ledgerReader.list({ limit: 10_000 })).filter(
      (e) => e.refs.chargeId === data.chargeId,
    );
    expect(all).toHaveLength(1);
  });

  it('KB search uses pgvector + full-text, respects validity and as_of', async () => {
    const h = await pgHarness();
    const now = await h.call('attention', 'search_knowledge', {
      query: '¿Cuál es la política de reembolso?',
    });
    expect(now.data.confirmed).toBe(true);
    expect(
      now.data.results.some(
        (r: { citation: { doc_id: string } }) => r.citation.doc_id === 'policy.refunds.es',
      ),
    ).toBe(true);
    const before = new Date(h.clock.now().getTime() - 1000);
    const past = await h.services.kb.search({ query: 'política de reembolso', asOf: before });
    expect(past.confirmed).toBe(false);
    const pol = await h.call('sales', 'get_policy', { policy_key: 'refunds' });
    expect(pol.data.citation.doc_id).toBe('policy.refunds.es');
  });

  it('price tables are versioned and exactly one is active', async () => {
    const v1 = await PgPriceTable.activate(
      pool,
      {
        version: `v1-${schema}`,
        chargeCurrency: 'BOB',
        prices: [{ productType: 'p', sku: 's', currency: 'BOB', unitPriceMinor: 100 }],
      },
      'board:test',
    );
    const v2 = await PgPriceTable.activate(
      pool,
      {
        version: `v2-${schema}`,
        chargeCurrency: 'BOB',
        prices: [{ productType: 'p', sku: 's', currency: 'BOB', unitPriceMinor: 200 }],
      },
      'board:test',
    );
    const t = await new PgPriceTable(pool, 0).load();
    expect(t.version).toBe(v2);
    expect(v1).not.toBe(v2);
    const active = await pool.query('SELECT count(*)::int AS n FROM price_tables WHERE active');
    expect(active.rows[0].n).toBe(1);
  });

  it('erasure keeps ledger references while removing PII', async () => {
    const h = await pgHarness();
    const { leadId, orderId } = await quoteAndCharge(h);
    await cancelSubscriptionsOfLead(h, leadId);
    await h.services.privacy.eraseSubject(leadId);
    expect((await h.repos.leads.get(leadId))?.contactHandle).toBeNull();
    expect((await h.repos.orders.get(orderId))?.facts).toEqual({ redacted: true });
  });

  // ---- regressions for review 2026-12-01 (SQL-level behaviour)
  it('H6 (pg): zero-norm query vector (NaN cosine) is not confirmed', async () => {
    const h = await pgHarness();
    const r = await h.call('attention', 'search_knowledge', { query: '¿qué es?' });
    expect(r.data.confirmed).toBe(false);
    expect(r.data.results).toEqual([]);
  });

  it('M3/M4 (pg): reversed entries excluded from reconciliation; summary aggregated in SQL; newest settlements first', async () => {
    const h = await pgHarness();
    const { quoteId, orderId } = await quoteAndCharge(h);
    const data = await paidData(h, quoteId);
    await h.services.paymentEvents.ingest(
      kaiaWebhook({ eventId: `evt_m3_${schema}`, type: 'charge.paid', data, at: h.clock.now() }),
    );
    await h.services.paymentEvents.processPending();
    const before = await h.repos.ledgerReader.reconciliationTotals('kaia-pay', 'BOB');
    const entry = (await h.repos.ledgerReader.list({ limit: 10_000 })).find((e) => e.orderId === orderId)!;
    await h.services.finance.reverseEntry(entry.id, 'test', 'board:test');
    const after = await h.repos.ledgerReader.reconciliationTotals('kaia-pay', 'BOB');
    expect(after.paymentsCount).toBe(before.paymentsCount - 1);
    const sum = await h.repos.ledgerReader.summarize({});
    expect(sum.some((t) => t.kind === 'reversal')).toBe(true);
    for (const d of ['a', 'b']) {
      await h.services.paymentEvents.ingest(
        kaiaWebhook({
          eventId: `evt_m4${d}_${schema}`,
          type: 'settlement.confirmed',
          data: { dispersionId: `d${d}_${schema}`, grossCents: 0, commissionCents: 0, netCents: 0, count: 0 },
          at: h.clock.now(),
        }),
      );
    }
    await h.services.paymentEvents.processPending();
    const recent = await h.repos.ledgerReader.listRecentByKind('settlement_reported', 1);
    expect(recent[0]?.refs.dispersionId).toBe(`db_${schema}`);
  });

  it('M5 (pg): erased leads are marked and skipped by the purge; order-linked escalations redacted', async () => {
    const h = await pgHarness();
    const { leadId, orderId } = await quoteAndCharge(h);
    await h.call('support', 'escalate_to_human', { order_id: orderId, reason: 'free text with a name' });
    await cancelSubscriptionsOfLead(h, leadId);
    await h.services.privacy.eraseSubject(leadId);
    expect((await h.repos.leads.get(leadId))?.erasedAt).toBeInstanceOf(Date);
    const r = await pool.query(`SELECT reason FROM board_tasks WHERE order_id = $1 AND kind = 'escalation'`, [
      orderId,
    ]);
    expect(r.rows.every((x) => x.reason === '[erased]')).toBe(true);
    const inactive = await h.repos.leads.listInactiveSince(new Date('2100-01-01T00:00:00Z'));
    expect(inactive.some((l) => l.id === leadId)).toBe(false);
  });

  it('M6 (pg): retiring/superseding a future-dated version does not violate the validity CHECK', async () => {
    const h = await pgHarness();
    const docId = `policy.future-${schema}`.toLowerCase();
    const doc = (content: string, validFrom: Date | null) => ({
      docId,
      kind: 'policy' as const,
      title: 'Futura',
      locale: 'es',
      productType: null,
      policyKey: `future-${schema}`.toLowerCase(),
      sourceRef: 't',
      validFrom,
      facts: {},
      content,
    });
    await h.services.kb.publish(
      doc('Texto programado para la próxima semana, versión uno.', new Date(Date.now() + 7 * 86_400_000)),
      't',
    );
    await expect(
      h.services.kb.publish(doc('Texto corregido antes de entrar en vigor, versión dos.', null), 't'),
    ).resolves.toMatchObject({ version: 2 });
    await expect(h.repos.kb.retire(docId, new Date())).resolves.toBeUndefined();
  });

  it('independent app instances on one database do not collide (ids, fake provider charges)', async () => {
    // Regression: sequential ids / per-instance fake charge counters restarted at 1 and hit primary
    // keys and the (provider, provider_charge_id) unique index of rows written by earlier instances.
    for (let i = 0; i < 3; i++) {
      const h = await pgHarness();
      const { charge, quoteId } = await quoteAndCharge(h);
      expect(charge.ok).toBe(true);
      const data = await paidData(h, quoteId);
      await h.services.paymentEvents.ingest(
        kaiaWebhook({ eventId: `evt_multi_${i}_${schema}`, type: 'charge.paid', data, at: h.clock.now() }),
      );
      await h.services.paymentEvents.processPending();
      expect(
        await h.repos.ledgerReader.findPaymentForCharge('kaia-pay', data.chargeId as string),
      ).not.toBeNull();
    }
  });

  it('duplicate keys surface as a safe conflict, not an internal error', async () => {
    const repos = createPgRepos(pool, { pool, inTx: false });
    const lead = {
      id: `lead_dup_${schema}`,
      displayName: null,
      contactChannel: 'web_chat' as const,
      contactHandle: null,
      stage: 'new' as const,
      locale: 'es',
      createdAt: new Date(),
      lastActivityAt: new Date(),
    };
    await repos.leads.insert(lead);
    await expect(repos.leads.insert(lead)).rejects.toMatchObject({ code: 'conflict' });
  });

  it('M-1 (pg): migrate() refuses to run when an applied migration was modified', async () => {
    const original = (
      await pool.query(`SELECT checksum FROM schema_migrations WHERE version = '001_init.sql'`)
    ).rows[0].checksum as string;
    expect(original).toMatch(/^[0-9a-f]{64}$/);
    await pool.query(`UPDATE schema_migrations SET checksum = $1 WHERE version = '001_init.sql'`, [
      '0'.repeat(64),
    ]);
    try {
      await expect(migrate(pool)).rejects.toThrow(/was modified after being applied/);
    } finally {
      await pool.query(`UPDATE schema_migrations SET checksum = $1 WHERE version = '001_init.sql'`, [
        original,
      ]);
    }
    expect(await migrate(pool)).toEqual([]);
  });

  it('M-3 (pg): case-linked escalations (incl. legacy rows without lead/order) are redacted on erasure', async () => {
    const h = await pgHarness();
    const { leadId } = await quoteAndCharge(h);
    const c = await h.call('support', 'open_case', { lead_id: leadId, category: 'technical', summary: 'x' });
    const t = await h.call('support', 'escalate_to_human', { case_id: c.data.case_id, reason: 'free text' });
    const legacyId = `tsk_legacy_${schema}`;
    await h.repos.boardTasks.insert({
      id: legacyId,
      kind: 'escalation',
      reason: 'legacy free text',
      orderId: null,
      leadId: null,
      refs: { caseId: c.data.case_id },
      status: 'open',
      createdBy: 'agent',
      createdAt: h.clock.now(),
      resolvedAt: null,
      resolvedBy: null,
    });
    await cancelSubscriptionsOfLead(h, leadId);
    await h.services.privacy.eraseSubject(leadId);
    expect((await h.repos.boardTasks.get(t.data.task_id))?.reason).toBe('[erased]');
    expect((await h.repos.boardTasks.get(legacyId))?.reason).toBe('[erased]');
  });

  it('M2 (pg): verified flag persisted only for channel-bridge inbound messages', async () => {
    const h = await pgHarness();
    const lead = await h.call('sales', 'upsert_lead', { channel: 'web_chat' });
    await h.call('sales', 'log_interaction', {
      lead_id: lead.data.lead_id,
      channel: 'web_chat',
      direction: 'inbound',
      summary: 'x',
    });
    await h.call('channel_gateway', 'log_interaction', {
      lead_id: lead.data.lead_id,
      channel: 'web_chat',
      direction: 'inbound',
      summary: 'y',
    });
    const list = await h.repos.interactions.listForLead(lead.data.lead_id);
    expect(list.map((i) => i.verified).sort()).toEqual([false, true]);
  });

  it('WhatsApp (pg): inbound dedupe by wamid, window, work item, statuses, counter and erasure', async () => {
    const h = await pgHarness({ whatsapp: true });
    const from = fakeWaId();
    const wamid = `wamid.TESTPG${randomBytes(6).toString('hex')}`;
    const payload = waInbound({ at: h.clock.now(), from, wamid, text: 'Hola' });
    expect(await deliverWa(h, payload)).toEqual({ status: 200, duplicate: false });
    expect(await deliverWa(h, payload)).toEqual({ status: 200, duplicate: true }); // same bytes
    await deliverWa(h, waInbound({ at: h.clock.now(), from, wamid, text: 'Hola otra vez' })); // same wamid
    const lead = await h.repos.leads.findByContact('whatsapp', `+${from}`);
    expect(lead).not.toBeNull();
    const leadId = lead!.id;
    expect(await h.repos.interactions.listForLead(leadId)).toHaveLength(1);
    const thread = (await h.repos.threads.listForLead(leadId))[0]!;
    expect(thread.lastInboundAt?.getTime()).toBe(Math.floor(h.clock.now().getTime() / 1000) * 1000);

    // Out-of-order inbound never moves the window backwards.
    await deliverWa(h, waInbound({ at: new Date(h.clock.now().getTime() - 7_200_000), from, type: 'audio' }));
    expect((await h.repos.threads.get(thread.id))?.lastInboundAt?.getTime()).toBe(
      thread.lastInboundAt?.getTime(),
    );
    const items = (await h.repos.workItems.listOpen('whatsapp', 100)).filter((w) => w.leadId === leadId);
    expect(items).toHaveLength(1);
    expect(items[0]?.pendingCount).toBe(2);

    // The audio got the fixed reply; then a normal reply; status updates stored.
    const r = await h.call('attention', 'send_message', {
      lead_id: leadId,
      thread_id: thread.id,
      kind: 'reply',
      body: 'Hola, ¿en qué te ayudo?',
    });
    expect(r.data.status).toBe('sent');
    const rec = await h.repos.whatsappMessages.getByOutbox(r.data.messageId);
    await deliverWa(h, waStatus({ wamid: rec!.wamid!, status: 'delivered', at: h.clock.now() }));
    await deliverWa(h, waStatus({ wamid: rec!.wamid!, status: 'sent', at: h.clock.now() }));
    expect(await h.repos.whatsappMessages.getByWamid(rec!.wamid!)).toMatchObject({
      status: 'delivered',
      pricingCategory: 'service',
    });

    // Failed outbound is a valid outbox status after migration 002.
    h.wa!.failures.push({ ok: false, errorCode: 131026, reason: 'rejected', retriable: false });
    const f = await h.call('attention', 'send_message', {
      lead_id: leadId,
      thread_id: thread.id,
      kind: 'reply',
      body: 'Otro',
    });
    expect((await h.repos.outbox.get(f.data.messageId))?.status).toBe('failed');

    // Work item: handled once; a new open item can be created afterwards (partial unique index).
    expect(await h.repos.workItems.markHandled(items[0]!.id, 'agent', null, h.clock.now())).toBe(true);
    expect(await h.repos.workItems.markHandled(items[0]!.id, 'agent', null, h.clock.now())).toBe(false);
    await deliverWa(h, waInbound({ at: h.clock.now(), from, text: 'sigo aquí' }));
    expect((await h.repos.workItems.listForLead(leadId)).filter((w) => w.status === 'open')).toHaveLength(1);

    // Pending raw event mentioning the customer + erasure.
    await h.services.whatsapp!.gateway.ingest({
      ...signedWa(waInbound({ at: h.clock.now(), from, text: 'pendiente' })),
      receivedAt: h.clock.now(),
    });
    await h.services.privacy.eraseSubject(leadId);
    expect(await h.repos.leads.get(leadId)).toBeNull();
    expect(await h.repos.whatsappMessages.listForLead(leadId)).toEqual([]);
    expect(await h.repos.workItems.listForLead(leadId)).toEqual([]);
    const leftovers = await pool.query(
      `SELECT count(*)::int AS n FROM whatsapp_events WHERE strpos(COALESCE(data::text, ''), $1) > 0`,
      [from],
    );
    expect(leftovers.rows[0].n).toBe(0);
  });

  it('WhatsApp (pg): the usage counter is atomic under concurrency and flags only once', async () => {
    const repos = createPgRepos(pool, { pool, inTx: false });
    const month = `20${String(Math.floor(Math.random() * 90) + 10)}-0${Math.floor(Math.random() * 9) + 1}`;
    await Promise.all(Array.from({ length: 20 }, () => repos.whatsappUsage.increment(month, 'service')));
    expect((await repos.whatsappUsage.get(month))?.serviceSent).toBe(20);
    const flags = await Promise.all(
      Array.from({ length: 5 }, () => repos.whatsappUsage.flag(month, 'warned', new Date())),
    );
    expect(flags.filter(Boolean)).toHaveLength(1);
  });
});
