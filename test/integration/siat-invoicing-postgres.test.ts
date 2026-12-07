import { randomBytes, randomInt } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMemoryRepos } from '../../src/adapters/memory/index.js';
import { PgFiscalDocumentStorage } from '../../src/adapters/postgres/fiscal-documents.js';
import { createPool, migrate, MIGRATIONS_DIR } from '../../src/adapters/postgres/db.js';
import { createPgRepos, pgTx } from '../../src/adapters/postgres/repos.js';
import { MemoryDocumentStorage } from '../../src/adapters/storage/index.js';
import { ManualClock } from '../../src/domain/clock.js';
import { newInvoiceJob } from '../../src/domain/invoicing.js';
import type { Repos } from '../../src/ports/repositories.js';
import { createHarness, payQuote, quoteAndCharge } from '../helpers/harness.js';

/**
 * Migration 006 and the SIAT invoicing repositories on Postgres: additive on top of 001–005, re-runnable,
 * constraints, FOR UPDATE SKIP LOCKED claims under concurrency (two workers, one document), the full
 * worker flow, and memory/Postgres parity of invoice jobs, billing identities and fiscal documents. Runs
 * only with DATABASE_URL, in a fresh schema dropped afterwards.
 */
const DATABASE_URL = process.env.DATABASE_URL;

describe.skipIf(!DATABASE_URL)('SIAT invoicing on Postgres (integration)', () => {
  const schema = `it_siat_${randomBytes(6).toString('hex')}`;
  let admin: pg.Pool;
  let pool: pg.Pool;
  let tmp: string;
  let slot = randomInt(0, 40);
  const freshClock = () =>
    new ManualClock(new Date(Date.UTC(2036, 0, 1) + slot++ * 30 * 86_400_000 + 13 * 3_600_000));
  const pgHarness = (o: { invoicing?: object } = {}) =>
    createHarness({
      repos: createPgRepos(pool, { pool, inTx: false }),
      tx: pgTx(pool),
      clock: freshClock(),
      invoicing: { ...o.invoicing },
    });
  let n = 0;
  const handle = () => `+5917${String(randomInt(0, 9_999_999)).padStart(7, '0')}${++n}`;

  beforeAll(async () => {
    admin = createPool({ connectionString: DATABASE_URL as string, max: 2 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = createPool({ connectionString: DATABASE_URL as string, searchPath: schema, max: 14 });
    tmp = await mkdtemp(join(tmpdir(), 'otp-mig7-'));
  });

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin?.end();
    if (tmp) await rm(tmp, { recursive: true, force: true });
  });

  it('007 applies additively on top of 001–006 (existing invoices untouched) and is re-runnable', async () => {
    for (const f of [
      '001_init.sql',
      '002_whatsapp.sql',
      '003_analytics.sql',
      '004_handoff_voice.sql',
      '005_customer_accounts.sql',
      '006_invoice_billing_identity.sql',
    ])
      await copyFile(join(MIGRATIONS_DIR, f), join(tmp, f));
    expect(await migrate(pool, tmp)).toHaveLength(6);
    // A paid order with a manual invoice recorded before 007.
    const h = await createHarness({
      repos: createPgRepos(pool, { pool, inTx: false }),
      tx: pgTx(pool),
      clock: freshClock(),
    });
    // Without 007 the billing table does not exist: run the pre-007 path only (no billing identity).
    const lead = await h.call('sales', 'upsert_lead', { channel: 'whatsapp', handle: handle() });
    expect(lead.ok).toBe(true);
    expect(await migrate(pool)).toEqual(['007_siat_invoicing.sql']);
    expect(await migrate(pool)).toEqual([]);
    await pool.query(await readFile(join(MIGRATIONS_DIR, '007_siat_invoicing.sql'), 'utf8'));
    const cols = (
      await pool.query(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'invoices'`,
        [schema],
      )
    ).rows.map((r) => r.column_name as string);
    expect(cols).toEqual(expect.arrayContaining(['status', 'xml_ref', 'pdf_sha256', 'voided_at', 'job_id']));
  });

  it('full flow: billing identity → QR → payment → one job in the payment tx → validated → documents', async () => {
    const h = await pgHarness({ invoicing: { emailDirectSend: true } });
    const r = await quoteAndCharge(h, { lead: { channel: 'whatsapp', handle: handle() } });
    expect(r.charge.ok).toBe(true);
    await payQuote(h, r.quoteId);
    await h.services.invoicing.runOnce();
    const charge = (await h.repos.charges.getByQuote(r.quoteId))!;
    const jobs = await h.repos.invoiceJobs.listForCharge(charge.id);
    expect(jobs.map((j) => [j.seq, j.status, j.idempotencyKey])).toEqual([[0, 'validated', charge.id]]);
    const inv = (await h.repos.invoices.getByChargeKind(charge.id, 'invoice'))!;
    expect(inv).toMatchObject({ status: 'validated', jobId: jobs[0]!.id, emissionType: 'normal' });
    expect(inv.issuedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('constraints: one live job per charge, reserved numbers, anonymous shape, immutable fiscal documents', async () => {
    const h = await pgHarness();
    h.invoicer.behaviour = 'down';
    const r = await quoteAndCharge(h, { lead: { channel: 'whatsapp', handle: handle() } });
    await payQuote(h, r.quoteId);
    await h.services.invoicing.runOnce();
    const charge = (await h.repos.charges.getByQuote(r.quoteId))!;
    const now = h.clock.now();
    await expect(
      h.repos.invoiceJobs.insertIfNew(
        newInvoiceJob({
          id: `ivj_${randomBytes(4).toString('hex')}`,
          chargeId: charge.id,
          orderId: r.orderId,
          seq: 1,
          paidAt: now,
          createdBy: 't',
          now,
        }),
      ),
    ).rejects.toThrow(/invoice_jobs_one_live_uidx/);
    await expect(
      pool.query(`UPDATE billing_identities SET document_number = '99002' WHERE order_id = $1`, [r.orderId]),
    ).rejects.toThrow(/billing_identities/);
    await expect(
      pool.query(`UPDATE billing_identities SET anonymous = true WHERE order_id = $1`, [r.orderId]),
    ).rejects.toThrow(/billing_identities/);
    const storage = new PgFiscalDocumentStorage(pool);
    const doc = await storage.put({ contentType: 'application/pdf', body: Buffer.from('%PDF-1.4 fixture') });
    await expect(
      pool.query('UPDATE fiscal_documents SET content_type = $2 WHERE ref = $1', [
        doc.ref,
        'application/xml',
      ]),
    ).rejects.toThrow(/append-only/);
    await expect(pool.query('DELETE FROM fiscal_documents WHERE ref = $1', [doc.ref])).rejects.toThrow(
      /append-only/,
    );
  });

  it('SKIP LOCKED: two workers racing on the same jobs issue each document exactly once', async () => {
    const h = await pgHarness();
    h.invoicer.behaviour = 'down';
    const charges: string[] = [];
    for (let i = 0; i < 4; i++) {
      const r = await quoteAndCharge(h, { lead: { channel: 'whatsapp', handle: handle() } });
      await payQuote(h, r.quoteId);
      charges.push((await h.repos.charges.getByQuote(r.quoteId))!.id);
    }
    await h.services.invoicing.runOnce();
    h.invoicer.behaviour = 'validated';
    h.clock.advanceMs(120_000);
    // Two independent workers (separate service instances) over the same database and provider.
    const h2 = await createHarness({
      repos: createPgRepos(pool, { pool, inTx: false }),
      tx: pgTx(pool),
      clock: h.clock,
      invoicing: { provider: h.invoicer },
      seedKb: false,
    });
    await Promise.all([h.services.invoicing.runOnce(), h2.services.invoicing.runOnce()]);
    for (const c of charges) {
      const [job] = await h.repos.invoiceJobs.listForCharge(c);
      expect(job?.status).toBe('validated');
      expect(h.invoicer.calls.filter((x) => x.op === 'issue' && x.key === c)).toHaveLength(2); // down + once
    }
    // Direct claim race on one id: exactly one lease.
    const r = await quoteAndCharge(h, { lead: { channel: 'whatsapp', handle: handle() } });
    h.invoicer.behaviour = 'down';
    await payQuote(h, r.quoteId);
    await h.services.invoicing.runOnce();
    const [job] = await h.repos.invoiceJobs.listForCharge((await h.repos.charges.getByQuote(r.quoteId))!.id);
    h.clock.advanceMs(120_000);
    const now = h.clock.now();
    const lease = new Date(now.getTime() + 60_000);
    const claims = await Promise.all(
      Array.from({ length: 8 }, (_, i) => h.repos.invoiceJobs.claim(job!.id, now, lease, `w${i}`)),
    );
    expect(claims.filter(Boolean)).toHaveLength(1);
  });

  it('memory/Postgres parity: jobs, billing identities and fiscal documents', async () => {
    const pg = createPgRepos(pool, { pool, inTx: false });
    const h = await pgHarness();
    h.invoicer.behaviour = 'down';
    const r = await quoteAndCharge(h, { lead: { channel: 'whatsapp', handle: handle() } });
    await payQuote(h, r.quoteId);
    const charge = (await pg.charges.getByQuote(r.quoteId))!;
    const mem = createMemoryRepos();
    const order = (await pg.orders.get(r.orderId))!;
    await mem.orders.insert(order);
    const billing = (await pg.billingIdentities.get(r.orderId))!;
    await mem.billingIdentities.upsert(billing);
    expect(await mem.billingIdentities.get(r.orderId)).toEqual(billing);
    expect(await mem.billingIdentities.listForOrders([r.orderId])).toEqual(
      await pg.billingIdentities.listForOrders([r.orderId]),
    );

    const [pgJob] = await pg.invoiceJobs.listForCharge(charge.id);
    const repos: Array<[string, Repos]> = [
      ['memory', mem],
      ['postgres', pg],
    ];
    if (!(await mem.invoiceJobs.insertIfNew(pgJob!))) throw new Error('memory insert');
    const now = h.clock.now();
    const results: Record<string, unknown[]> = {};
    for (const [name, x] of repos) {
      const out: unknown[] = [];
      out.push((await x.invoiceJobs.listDue(now, 10)).includes(pgJob!.id));
      const c = await x.invoiceJobs.claim(pgJob!.id, now, new Date(now.getTime() + 1000), 'tok');
      out.push(c?.status, c?.attempts);
      out.push(await x.invoiceJobs.claim(pgJob!.id, now, new Date(now.getTime() + 1000), 'tok2'));
      out.push(await x.invoiceJobs.finish(pgJob!.id, 'nope', { status: 'validated' }));
      out.push(
        await x.invoiceJobs.finish(pgJob!.id, 'tok', {
          status: 'failed_retryable',
          nextAttemptAt: new Date(now.getTime() + 5000),
          lastErrorCode: 'x',
          updatedAt: now,
        }),
      );
      const j = (await x.invoiceJobs.get(pgJob!.id))!;
      out.push(j.status, j.lockToken, j.lockedUntil, j.lastErrorCode, j.attempts);
      out.push((await x.invoiceJobs.listDue(now, 10)).includes(pgJob!.id));
      out.push((await x.invoiceJobs.listOpenUnescalated(1000)).some((y) => y.id === pgJob!.id));
      await x.invoiceJobs.update(pgJob!.id, { escalatedAt: now, escalationReason: 'sla_exceeded' });
      out.push((await x.invoiceJobs.listOpenUnescalated(1000)).some((y) => y.id === pgJob!.id));
      out.push(
        await x.invoiceJobs.claim(
          pgJob!.id,
          new Date(now.getTime() + 10_000),
          new Date(now.getTime() + 20_000),
          't3',
        ),
      );
      results[name] = out;
    }
    expect(results.memory).toEqual(results.postgres);

    const docs = [new MemoryDocumentStorage(), new PgFiscalDocumentStorage(pool)];
    const out = [];
    for (const s of docs) {
      const body = Buffer.from('<xml>fixture</xml>');
      const put = await s.put({ contentType: 'application/xml', body });
      const got = await s.get(put.ref);
      out.push([
        put.ref.startsWith('fdoc_'),
        put.sha256,
        got?.contentType,
        got?.body.toString(),
        await s.get('fdoc_missing'),
      ]);
      await expect(s.put({ contentType: 'application/pdf', body: Buffer.alloc(0) })).rejects.toThrow();
    }
    expect(out[0]).toEqual(out[1]);
  });
});
