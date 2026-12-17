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
import { MemoryEmailSender } from '../../src/adapters/email/index.js';
import { EmailInvoicingProvider } from '../../src/adapters/invoicing/email.js';
import { createLogger } from '../../src/observability/logger.js';
import { ManualClock } from '../../src/domain/clock.js';
import type { InboundEmail } from '../../src/domain/inbound-email.js';
import { newInvoiceJob } from '../../src/domain/invoicing.js';
import type { Repos } from '../../src/ports/repositories.js';
import { createHarness, payQuote, quoteAndCharge } from '../helpers/harness.js';
import { invoicePdf, providerReply, TEST_BOB_PRICES } from '../helpers/invoicing.js';

/**
 * Migration 007 and the SIAT invoicing repositories on Postgres: additive on top of 001–006, re-runnable,
 * constraints (one live job, unique reference, inbound replay protection, immutable documents), FOR UPDATE
 * SKIP LOCKED claims under concurrency (two workers, one request e-mail per job; one accepted reply), the
 * full flow, and memory/Postgres parity. Runs only with DATABASE_URL, in a fresh schema dropped afterwards.
 */
const DATABASE_URL = process.env.DATABASE_URL;

describe.skipIf(!DATABASE_URL)('SIAT invoicing on Postgres (integration)', () => {
  const schema = `it_siat_${randomBytes(6).toString('hex')}`;
  let admin: pg.Pool;
  let pool: pg.Pool;
  let tmp: string;
  let slot = randomInt(0, 40);
  // Tuesdays 09:00 La Paz (inside the provider's business hours), far apart.
  const freshClock = () =>
    new ManualClock(new Date(Date.UTC(2036, 0, 1) + slot++ * 28 * 86_400_000 + 13 * 3_600_000));
  const pgHarness = (o: { invoicing?: object } = {}) =>
    createHarness({
      repos: createPgRepos(pool, { pool, inTx: false }),
      tx: pgTx(pool),
      clock: freshClock(),
      invoicing: { ...o.invoicing },
      prices: TEST_BOB_PRICES,
      // Fiscal documents in Postgres, as in production (inbound_emails references them).
      accounts: { storage: new PgFiscalDocumentStorage(pool) },
    });
  let n = 0;
  const handle = () => `+5917${String(randomInt(0, 9_999_999)).padStart(7, '0')}${++n}`;
  const order12 = { termMonths: 12, quantity: 3 };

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

  it('007 applies additively on top of 001–006 and is re-runnable; the 005 invoice CHECK is widened', async () => {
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
    const before = (
      await pool.query(
        `SELECT conname FROM pg_constraint WHERE conrelid = 'invoices'::regclass AND contype = 'c' ORDER BY conname`,
      )
    ).rows.map((r) => r.conname as string);
    expect(before).toContain('invoices_check');
    const h = await createHarness({
      repos: createPgRepos(pool, { pool, inTx: false }),
      tx: pgTx(pool),
      clock: freshClock(),
    });
    expect((await h.call('sales', 'upsert_lead', { channel: 'whatsapp', handle: handle() })).ok).toBe(true);
    // 008/009 (reseller provider balance gate) and 010 (order notices) follow 007 in the same run.
    expect(await migrate(pool)).toEqual([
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
    await pool.query(await readFile(join(MIGRATIONS_DIR, '007_siat_invoicing.sql'), 'utf8'));
    const after = (
      await pool.query(
        `SELECT conname FROM pg_constraint WHERE conrelid = 'invoices'::regclass AND contype = 'c' ORDER BY conname`,
      )
    ).rows.map((r) => r.conname as string);
    expect(after).toContain('invoices_document_check');
    expect(after).not.toContain('invoices_check');
    const cols = async (t: string) =>
      (
        await pool.query(
          `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2`,
          [schema, t],
        )
      ).rows.map((r) => r.column_name as string);
    expect(await cols('invoices')).toEqual(
      expect.arrayContaining(['status', 'pdf_sha256', 'voided_at', 'job_id']),
    );
    expect(await cols('invoices')).not.toContain('xml_ref');
    expect(await cols('invoice_jobs')).toEqual(
      expect.arrayContaining([
        'provider_reference',
        'request_message_id',
        'sla_due_at',
        'needs_review_reason',
      ]),
    );
    expect(await cols('inbound_emails')).toEqual(
      expect.arrayContaining(['provider_email_id', 'svix_id', 'from_hash']),
    );
  });

  it('full flow: payment → one job in the payment tx → request → reply → validated, delivered, Mi cuenta', async () => {
    const h = await pgHarness({ invoicing: { emailDirectSend: true } });
    const r = await quoteAndCharge(h, {
      lead: { channel: 'email', handle: `c${randomInt(0, 1e9)}@example.com` },
      ...order12,
    });
    expect(r.charge.ok).toBe(true);
    await payQuote(h, r.quoteId);
    await h.services.invoicing.runOnce();
    const charge = (await h.repos.charges.getByQuote(r.quoteId))!;
    const [job] = await h.repos.invoiceJobs.listForCharge(charge.id);
    expect(job).toMatchObject({ seq: 0, status: 'sent_to_provider', idempotencyKey: charge.id });
    // The entry point for other flows (wholesaler balance) is idempotent, also concurrently.
    const again = await Promise.all([
      h.services.invoicing.enqueueInvoice(r.orderId),
      h.services.invoicing.enqueueInvoice(r.orderId),
    ]);
    expect(again.map((x) => [x.status, x.jobId])).toEqual([
      ['already_enqueued', job!.id],
      ['already_enqueued', job!.id],
    ]);
    expect(await h.repos.invoiceJobs.listForCharge(charge.id)).toHaveLength(1);
    expect(await h.repos.invoiceJobs.getByReference(job!.providerReference!)).toMatchObject({ id: job!.id });
    expect(
      (await h.repos.invoiceJobs.findByMessageIds([job!.requestMessageId!.toUpperCase()])).map((j) => j.id),
    ).toEqual([job!.id]);
    await providerReply(h, job!, { subject: `Factura N° 12 ${job!.providerReference}` });
    const done = (await h.repos.invoiceJobs.get(job!.id))!;
    expect(done).toMatchObject({ status: 'validated', invoiceNumber: '12', pdfContentCheck: 'verified' });
    const inv = (await h.repos.invoices.getByChargeKind(charge.id, 'invoice'))!;
    expect(inv).toMatchObject({
      status: 'validated',
      jobId: job!.id,
      siatNumber: '12',
      cuf: null,
      providerRef: job!.providerReference,
    });
    const stored = await new PgFiscalDocumentStorage(pool).get(done.pdfRef!);
    expect(stored?.body.equals(invoicePdf())).toBe(true);
    expect(h.email.sent.filter((m) => m.tag === 'invoice')).toHaveLength(1);
    const cc = await pool.query('SELECT content_check FROM fiscal_documents WHERE ref = $1', [done.pdfRef]);
    expect(
      (await h.repos.inboundEmails.list({ status: 'accepted', limit: 50 })).some(
        (x) => x.fiscalDocumentRef === done.pdfRef,
      ),
    ).toBe(true);
    expect(cc.rows[0]?.content_check).toBe('verified');
  });

  it('constraints: one live job, unique reference, inbound replay, immutable PDFs, invoice document check', async () => {
    const h = await pgHarness();
    const r = await quoteAndCharge(h, { lead: { channel: 'whatsapp', handle: handle() }, ...order12 });
    await payQuote(h, r.quoteId);
    await h.services.invoicing.runOnce();
    const charge = (await h.repos.charges.getByQuote(r.quoteId))!;
    const [job] = await h.repos.invoiceJobs.listForCharge(charge.id);
    const now = h.clock.now();
    const other = newInvoiceJob({
      id: `ivj_${randomBytes(4).toString('hex')}`,
      chargeId: charge.id,
      orderId: r.orderId,
      seq: 1,
      paidAt: now,
      createdBy: 't',
      now,
    });
    await expect(h.repos.invoiceJobs.insertIfNew(other)).rejects.toThrow(/invoice_jobs_one_live_uidx/);
    await expect(
      pool.query(`UPDATE invoice_jobs SET provider_reference = 'OT-FAC-IIIIII' WHERE id = $1`, [job!.id]),
    ).rejects.toThrow(/invoice_jobs/);
    await expect(
      pool.query(`UPDATE invoice_jobs SET status = 'validated' WHERE id = $1`, [job!.id]),
    ).rejects.toThrow(/invoice_jobs/);
    await expect(
      pool.query(`UPDATE billing_identities SET document_number = '99002' WHERE order_id = $1`, [r.orderId]),
    ).rejects.toThrow(/billing_identities/);
    const row = (id: string, svix: string | null): InboundEmail => ({
      id: `inb_${randomBytes(4).toString('hex')}`,
      providerEmailId: id,
      svixId: svix,
      receivedAt: now,
      fromAddress: null,
      fromHash: null,
      subject: null,
      status: 'pending',
      reason: null,
      matchedJobId: null,
      smokeJobId: null,
      attachmentSha256: null,
      fiscalDocumentRef: null,
      attempts: 0,
      lockedUntil: null,
      processedAt: null,
    });
    const eid = `rcv_${randomBytes(6).toString('hex')}`;
    const sid = `msg_${randomBytes(6).toString('hex')}`;
    expect(await h.repos.inboundEmails.insertIfNew(row(eid, sid))).toBe(true);
    expect(await h.repos.inboundEmails.insertIfNew(row(eid, null))).toBe(false);
    expect(await h.repos.inboundEmails.insertIfNew(row(`${eid}x`, sid))).toBe(false);
    expect(await h.repos.inboundEmails.recordWebhookDelivery(sid, 'email.received', now)).toBe(true);
    expect(await h.repos.inboundEmails.recordWebhookDelivery(sid, 'email.received', now)).toBe(false);
    const storage = new PgFiscalDocumentStorage(pool);
    const doc = await storage.put({
      contentType: 'application/pdf',
      body: invoicePdf(),
      contentCheck: 'verified',
    });
    await expect(
      pool.query('UPDATE fiscal_documents SET content_check = NULL WHERE ref = $1', [doc.ref]),
    ).rejects.toThrow(/append-only/);
    await expect(pool.query('DELETE FROM fiscal_documents WHERE ref = $1', [doc.ref])).rejects.toThrow(
      /append-only/,
    );
    await expect(
      pool.query(
        `INSERT INTO fiscal_documents (ref, content_type, size_bytes, sha256, body, created_at) VALUES ('fdoc_x1','application/xml',1,$1,'\\x00'::bytea,now())`,
        ['0'.repeat(64)],
      ),
    ).rejects.toThrow(/fiscal_documents/);
    // An automatic invoice row may lack number/CUF only with job + PDF.
    await expect(
      pool.query(
        `INSERT INTO invoices (id, customer_id, order_id, charge_id, kind, issued_on, created_by, created_at)
         SELECT 'inv_bad', customer_id, order_id, charge_id, 'invoice', issued_on, 't', now() FROM invoices WHERE kind = 'receipt' LIMIT 1`,
      ),
    ).rejects.toThrow(/invoices_document_check/);
  });

  it('SKIP LOCKED: two workers send each request once; concurrent replies accept one PDF', async () => {
    const h = await pgHarness({ invoicing: { emailDirectSend: true } });
    h.invoicer.behaviour = 'down';
    const charges: string[] = [];
    for (let i = 0; i < 4; i++) {
      const r = await quoteAndCharge(h, { lead: { channel: 'whatsapp', handle: handle() }, ...order12 });
      await payQuote(h, r.quoteId);
      charges.push((await h.repos.charges.getByQuote(r.quoteId))!.id);
    }
    await h.services.invoicing.runOnce();
    h.invoicer.behaviour = 'ok';
    h.clock.advanceMs(120_000);
    const before = h.invoicer.calls.length;
    const h2 = await createHarness({
      repos: createPgRepos(pool, { pool, inTx: false }),
      tx: pgTx(pool),
      clock: h.clock,
      invoicing: { provider: h.invoicer, emailDirectSend: true },
      prices: TEST_BOB_PRICES,
      accounts: { storage: new PgFiscalDocumentStorage(pool) },
      seedKb: false,
    });
    await Promise.all([h.services.invoicing.runOnce(), h2.services.invoicing.runOnce()]);
    const jobs = [];
    for (const c of charges) {
      const [job] = await h.repos.invoiceJobs.listForCharge(c);
      expect(job?.status).toBe('sent_to_provider');
      jobs.push(job!);
    }
    // One send per job in that pass (the lease is exclusive), each with its own reference.
    expect(h.invoicer.calls.length - before).toBe(4);
    expect(new Set(jobs.map((j) => j.providerReference)).size).toBe(4);
    // Two replies for the same job processed concurrently by two workers: exactly one acceptance.
    const job = jobs[0]!;
    await providerReply(h, job, { run: false });
    await providerReply(h, job, { run: false });
    h2.inbox.emails.clear();
    for (const [k, v] of h.inbox.emails) h2.inbox.emails.set(k, v);
    for (const [k, v] of h.inbox.files) h2.inbox.files.set(k, v);
    await Promise.all([h.services.invoicing.runOnce(), h2.services.invoicing.runOnce()]);
    expect((await h.repos.invoiceJobs.get(job.id))?.status).toBe('validated');
    const rows = (await h.repos.inboundEmails.list({ status: null, limit: 50 })).filter(
      (x) => x.matchedJobId === job.id,
    );
    expect(rows.map((x) => x.status).sort()).toEqual(['accepted', 'duplicate']);
    const delivered = [...h.email.sent, ...h2.email.sent].filter((m) => m.tag === 'invoice');
    expect(delivered).toHaveLength(1);
    // Direct claim race on one id: exactly one lease.
    const r = await quoteAndCharge(h, { lead: { channel: 'whatsapp', handle: handle() }, ...order12 });
    h.invoicer.behaviour = 'down';
    await payQuote(h, r.quoteId);
    await h.services.invoicing.runOnce();
    const [j3] = await h.repos.invoiceJobs.listForCharge((await h.repos.charges.getByQuote(r.quoteId))!.id);
    h.clock.advanceMs(120_000);
    const now = h.clock.now();
    const lease = new Date(now.getTime() + 60_000);
    const claims = await Promise.all(
      Array.from({ length: 8 }, (_, i) => h.repos.invoiceJobs.claim(j3!.id, now, lease, `w${i}`)),
    );
    expect(claims.filter(Boolean)).toHaveLength(1);
  });

  it('memory/Postgres parity: jobs, inbound e-mails and fiscal documents', async () => {
    const pgr = createPgRepos(pool, { pool, inTx: false });
    const h = await pgHarness();
    h.invoicer.behaviour = 'down';
    const r = await quoteAndCharge(h, { lead: { channel: 'whatsapp', handle: handle() }, ...order12 });
    await payQuote(h, r.quoteId);
    // Let the worker pass kicked by the payment finish: it would otherwise race the inbound rows below.
    await h.services.invoicing.runOnce();
    const charge = (await pgr.charges.getByQuote(r.quoteId))!;
    const mem = createMemoryRepos();
    await mem.orders.insert((await pgr.orders.get(r.orderId))!);
    const billing = (await pgr.billingIdentities.get(r.orderId))!;
    await mem.billingIdentities.upsert(billing);
    expect(await mem.billingIdentities.listForOrders([r.orderId])).toEqual(
      await pgr.billingIdentities.listForOrders([r.orderId]),
    );

    const [pgJob] = await pgr.invoiceJobs.listForCharge(charge.id);
    if (!(await mem.invoiceJobs.insertIfNew(pgJob!))) throw new Error('memory insert');
    const repos: Array<[string, Repos]> = [
      ['memory', mem],
      ['postgres', pgr],
    ];
    const now = h.clock.now();
    const ref = `OT-FAC-${randomBytes(3)
      .toString('hex')
      .toUpperCase()
      .replace(/[^0-9A-F]/g, '0')}`;
    const mid = `<ot-fac-x.${randomBytes(4).toString('hex')}@facturas.example.com>`;
    const results: Record<string, unknown[]> = {};
    for (const [name, x] of repos) {
      const out: unknown[] = [];
      const id = pgJob!.id;
      out.push((await x.invoiceJobs.listDue(now, 50)).includes(id));
      const c = await x.invoiceJobs.claim(id, now, new Date(now.getTime() + 1000), 'tok');
      out.push(c?.status, c?.attempts);
      out.push(await x.invoiceJobs.claim(id, now, new Date(now.getTime() + 1000), 'tok2'));
      out.push(await x.invoiceJobs.patchLeased(id, 'nope', { providerReference: ref }));
      out.push(
        await x.invoiceJobs.patchLeased(id, 'tok', {
          providerReference: ref,
          requestMessageId: mid,
          lastMessageId: mid,
        }),
      );
      out.push(await x.invoiceJobs.transition(id, ['sending'], { status: 'cancelled' }, now)); // leased → false
      out.push(await x.invoiceJobs.finish(id, 'nope', { status: 'sent_to_provider' }));
      out.push(
        await x.invoiceJobs.finish(id, 'tok', {
          status: 'sent_to_provider',
          sentAt: now,
          slaDueAt: new Date(now.getTime() + 60_000),
          requestEmailId: 'em_1',
          updatedAt: now,
        }),
      );
      const j = (await x.invoiceJobs.get(id))!;
      out.push(j.status, j.lockToken, j.lockedUntil, j.providerReference === ref, j.attempts);
      out.push((await x.invoiceJobs.findByMessageIds([mid.slice(1, -1).toUpperCase()])).map((y) => y.id));
      out.push((await x.invoiceJobs.findByOutboundEmailId('em_1'))?.id ?? null);
      out.push((await x.invoiceJobs.getByReference(ref))?.id ?? null);
      out.push((await x.invoiceJobs.listSlaDue(now, 50)).some((y) => y.id === id));
      out.push(
        (await x.invoiceJobs.listSlaDue(new Date(now.getTime() + 60_000), 500)).some((y) => y.id === id),
      );
      out.push(await x.invoiceJobs.transition(id, ['queued'], { status: 'cancelled' }, now));
      out.push(
        await x.invoiceJobs.transition(
          id,
          ['sent_to_provider'],
          { status: 'needs_review', needsReviewReason: 'r' },
          now,
        ),
      );
      out.push((await x.invoiceJobs.get(id))?.status);
      await x.invoiceJobs.update(id, { sendOutcomeUnknownAt: now });
      out.push((await x.invoiceJobs.get(id))?.sendOutcomeUnknownAt?.toISOString());
      out.push((await x.invoiceJobs.listDue(new Date(now.getTime() + 1e9), 500)).includes(id));
      results[name] = out;
    }
    expect(results.memory).toEqual(results.postgres);

    const inb: Record<string, unknown[]> = {};
    const eid = `rcv_${randomBytes(6).toString('hex')}`;
    for (const [name, x] of repos) {
      const out: unknown[] = [];
      const row: InboundEmail = {
        id: `inb_${name}_${eid}`,
        providerEmailId: eid,
        svixId: null,
        receivedAt: now,
        fromAddress: null,
        fromHash: null,
        subject: null,
        status: 'pending',
        reason: null,
        matchedJobId: null,
        smokeJobId: null,
        attachmentSha256: null,
        fiscalDocumentRef: null,
        attempts: 0,
        lockedUntil: null,
        processedAt: null,
      };
      out.push(await x.inboundEmails.insertIfNew(row));
      out.push((await x.inboundEmails.listPending(now, 500)).includes(row.id));
      const c = await x.inboundEmails.claim(row.id, now, new Date(now.getTime() + 1000));
      out.push(c?.status);
      out.push(await x.inboundEmails.claim(row.id, now, new Date(now.getTime() + 1000)));
      out.push(
        await x.inboundEmails.updateIf(
          row.id,
          { status: 'processing', lockedUntil: new Date(0) },
          { reason: 'x' },
        ),
      );
      out.push(
        await x.inboundEmails.updateIf(
          row.id,
          { status: 'processing', lockedUntil: c!.lockedUntil },
          { reason: 'y' },
        ),
      );
      out.push(await x.inboundEmails.updateIf(row.id, { status: 'pending' }, { reason: 'z' }));
      out.push((await x.inboundEmails.get(row.id))?.reason);
      await x.inboundEmails.update(row.id, {
        status: 'pending',
        attempts: 1,
        lockedUntil: new Date(now.getTime() + 5000),
      });
      out.push((await x.inboundEmails.listPending(now, 500)).includes(row.id));
      out.push((await x.inboundEmails.listPending(new Date(now.getTime() + 5000), 500)).includes(row.id));
      await x.inboundEmails.update(row.id, {
        status: 'needs_review',
        reason: 'unmatched',
        lockedUntil: null,
        processedAt: now,
      });
      const g = (await x.inboundEmails.get(row.id))!;
      out.push(g.status, g.reason, g.attempts, g.processedAt?.toISOString());
      out.push(
        (await x.inboundEmails.list({ status: 'needs_review', limit: 500 })).some((y) => y.id === row.id),
      );
      // Retention (the shared database holds rows of other tests: compare the effect on this row).
      await x.inboundEmails.purge({
        inboundBefore: new Date(now.getTime() - 1),
        webhookEventsBefore: new Date(0),
      });
      out.push((await x.inboundEmails.get(row.id)) !== null);
      await x.inboundEmails.purge({
        inboundBefore: new Date(now.getTime() + 1),
        webhookEventsBefore: new Date(0),
      });
      out.push(await x.inboundEmails.get(row.id));
      results[name] = out;
      inb[name] = out;
    }
    expect(inb.memory).toEqual(inb.postgres);

    const docs = [new MemoryDocumentStorage(), new PgFiscalDocumentStorage(pool)];
    const out = [];
    for (const s of docs) {
      const body = invoicePdf();
      const put = await s.put({ contentType: 'application/pdf', body, contentCheck: 'not_found' });
      const got = await s.get(put.ref);
      out.push([
        put.ref.startsWith('fdoc_'),
        put.sha256,
        got?.contentType,
        got?.body.equals(body),
        await s.get('fdoc_missing'),
      ]);
      await expect(s.put({ contentType: 'application/pdf', body: Buffer.alloc(0) })).rejects.toThrow();
    }
    expect(out[0]).toEqual(out[1]);
  });
  it('"sin factura" on Postgres: stored tri-state, CHECKs, no job at payment, memory parity', async () => {
    const h = await pgHarness();
    const r = await quoteAndCharge(h, {
      lead: { channel: 'whatsapp', handle: handle() },
      ...order12,
      billing: { invoice_requested: false },
    });
    await payQuote(h, r.quoteId);
    await h.services.invoicing.runOnce();
    const charge = (await h.repos.charges.getByQuote(r.quoteId))!;
    expect(await h.repos.invoiceJobs.listForCharge(charge.id)).toHaveLength(0);
    expect(
      (await h.repos.boardTasks.listOpen()).filter(
        (t) => t.kind === 'invoice_due' && t.orderId === r.orderId,
      ),
    ).toHaveLength(0);
    const b = (await h.repos.billingIdentities.get(r.orderId))!;
    expect(b).toMatchObject({
      invoiceRequested: false,
      documentType: null,
      documentNumber: null,
      legalName: null,
      invoiceEmail: null,
    });
    expect((await h.repos.billingIdentities.listNotRequested(500)).map((x) => x.orderId)).toContain(
      r.orderId,
    );
    // Document/name only NULL with "sin factura"; "sin factura" never carries fiscal data.
    await expect(
      pool.query(`UPDATE billing_identities SET invoice_requested = true WHERE order_id = $1`, [r.orderId]),
    ).rejects.toThrow(/billing_identities/);
    await expect(
      pool.query(
        `UPDATE billing_identities SET document_type = 5, document_number = '1000000010' WHERE order_id = $1`,
        [r.orderId],
      ),
    ).rejects.toThrow(/billing_identities/);
    await expect(
      pool.query(`UPDATE billing_identities SET invoice_email = 'x@example.com' WHERE order_id = $1`, [
        r.orderId,
      ]),
    ).rejects.toThrow(/billing_identities/);
    const mem = createMemoryRepos();
    await mem.orders.insert((await h.repos.orders.get(r.orderId))!);
    await mem.billingIdentities.upsert(b);
    expect(await mem.billingIdentities.listForOrders([r.orderId])).toEqual(
      await h.repos.billingIdentities.listForOrders([r.orderId]),
    );
    expect((await mem.billingIdentities.listNotRequested(10)).map((x) => x.orderId)).toEqual([r.orderId]);
  });

  it('smoke test on Postgres: separate table, test PDF, inbound link, no invoices row; repo parity', async () => {
    const providerMail = new MemoryEmailSender();
    const h = await createHarness({
      repos: createPgRepos(pool, { pool, inTx: false }),
      tx: pgTx(pool),
      clock: freshClock(),
      prices: TEST_BOB_PRICES,
      accounts: { storage: new PgFiscalDocumentStorage(pool) },
      invoicing: {
        enabled: false,
        issuer: null,
        provider: new EmailInvoicingProvider({
          sender: providerMail,
          from: 'Facturación <facturacion@facturas.example.com>',
          to: 'facturas@provider.example',
          logger: createLogger({ sink: () => undefined }),
        }),
      },
    });
    const invoicesBefore = Number((await pool.query('SELECT count(*) AS n FROM invoices')).rows[0].n);
    const r = await h.services.invoiceSmoke.create({
      deliveryEmail: 'operador@example.com',
      boardActor: 'board:t',
    });
    expect(r.status).toBe('sent_to_provider');
    const job = (await h.repos.invoiceSmokeJobs.get(r.jobId))!;
    await providerReply(h, job, { pdfs: [invoicePdf('0000000')] });
    const st = await h.services.invoiceSmoke.status(r.jobId);
    expect(st).toMatchObject({ status: 'validated', matchMethod: 'header', delivered: true });
    const doc = (
      await pool.query('SELECT is_test, content_check FROM fiscal_documents WHERE sha256 = $1', [st.sha256])
    ).rows[0];
    expect(doc).toEqual({ is_test: true, content_check: null });
    const inbound = (
      await pool.query(
        'SELECT status, smoke_job_id, matched_job_id FROM inbound_emails WHERE smoke_job_id = $1',
        [r.jobId],
      )
    ).rows;
    expect(inbound).toEqual([{ status: 'accepted', smoke_job_id: r.jobId, matched_job_id: null }]);
    expect(Number((await pool.query('SELECT count(*) AS n FROM invoices')).rows[0].n)).toBe(invoicesBefore);
    await expect(
      pool.query(`UPDATE invoice_smoke_jobs SET is_test = false WHERE id = $1`, [r.jobId]),
    ).rejects.toThrow(/invoice_smoke_jobs/);
    await expect(
      pool.query(`UPDATE invoice_smoke_jobs SET status = 'validated', pdf_ref = NULL WHERE id = $1`, [
        r.jobId,
      ]),
    ).rejects.toThrow(/invoice_smoke_jobs/);

    // Repository parity (memory vs Postgres) on a fresh smoke job.
    const mem = createMemoryRepos();
    const pgr = createPgRepos(pool, { pool, inTx: false });
    const now = h.clock.now();
    const ref = `OT-FAC-${['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'][randomInt(0, 8)]}${String(randomInt(0, 99999)).padStart(5, '0')}`;
    const mid = `<ot-fac-x.${randomBytes(4).toString('hex')}@facturas.example.com>`;
    const out: Record<string, unknown[]> = {};
    for (const [name, x] of [
      ['memory', mem],
      ['postgres', pgr],
    ] as const) {
      const o: unknown[] = [];
      const id = `ivs_${name}_${randomBytes(4).toString('hex')}`;
      const emailId = `em_${randomBytes(4).toString('hex')}`;
      await x.invoiceSmokeJobs.insert({
        ...job,
        id,
        providerReference: ref,
        idempotencyKey: `ot-fac-${ref.slice(7).toLowerCase()}-smoke-0`,
        requestMessageId: mid,
        requestEmailId: emailId,
        status: 'sent_to_provider',
        matchMethod: null,
        pdfRef: null,
        pdfSha256: null,
        inboundEmailId: null,
        validatedAt: null,
        deliveryStatus: null,
        deliveryEmailId: null,
        deliveredAt: null,
        createdAt: now,
        updatedAt: now,
      });
      await expect(
        x.invoiceSmokeJobs.insert({ ...job, id: `${id}x`, providerReference: ref }),
      ).rejects.toThrow(/Duplicate record/);
      o.push((await x.invoiceSmokeJobs.getByReference(ref))?.id === id);
      o.push(
        (await x.invoiceSmokeJobs.findByMessageIds([mid.slice(1, -1).toUpperCase()])).map((y) => y.id === id),
      );
      o.push((await x.invoiceSmokeJobs.findByOutboundEmailId(emailId))?.id === id);
      o.push(await x.invoiceSmokeJobs.transition(id, ['validated'], { status: 'needs_review' }));
      o.push(
        await x.invoiceSmokeJobs.transition(id, ['sent_to_provider'], {
          status: 'needs_review',
          needsReviewReason: 'invalid_pdf',
          matchMethod: 'subject',
        }),
      );
      await x.invoiceSmokeJobs.update(id, { deliveryStatus: 'failed', updatedAt: now });
      const g = (await x.invoiceSmokeJobs.get(id))!;
      o.push(g.status, g.needsReviewReason, g.matchMethod, g.deliveryStatus, g.deliveryEmail);
      out[name] = o;
      // Postgres keeps the reference unique: free it for the next adapter.
      if (name === 'postgres') await pool.query('DELETE FROM invoice_smoke_jobs WHERE id = $1', [id]);
    }
    expect(out.memory).toEqual(out.postgres);
  });
});
