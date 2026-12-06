import { randomBytes, randomInt } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool, migrate, MIGRATIONS_DIR } from '../../src/adapters/postgres/db.js';
import { createPgRepos, pgTx } from '../../src/adapters/postgres/repos.js';
import { ManualClock } from '../../src/domain/clock.js';
import { addBoliviaDays, boliviaDay, boliviaDayStart } from '../../src/domain/time.js';
import { createHarness, paidCustomer, payQuote, quoteAndCharge, type Harness } from '../helpers/harness.js';

/**
 * Migration 005 and the customer-account repositories on Postgres: additive on top of 001–004,
 * re-runnable, constraints, atomic OTP verification under concurrency, exactly-once order application,
 * parity with the in-memory adapter, and erasure order with foreign keys. Runs only with DATABASE_URL,
 * in a fresh schema dropped afterwards.
 */
const DATABASE_URL = process.env.DATABASE_URL;

describe.skipIf(!DATABASE_URL)('customer accounts on Postgres (integration)', () => {
  const schema = `it_acc_${randomBytes(6).toString('hex')}`;
  const run = randomBytes(4).toString('hex');
  let admin: pg.Pool;
  let pool: pg.Pool;
  let tmp: string;
  let slot = randomInt(0, 40);
  /** Each scenario gets its own 120-day window so expiry-range queries never see other scenarios. */
  const freshClock = () => new ManualClock(new Date(Date.UTC(2034, 0, 1) + slot++ * 120 * 86_400_000));
  const pgHarness = (clock = freshClock(), extra: Parameters<typeof createHarness>[0] = {}) =>
    createHarness({ repos: createPgRepos(pool, { pool, inTx: false }), tx: pgTx(pool), clock, ...extra });
  let n = 0;
  const handle = () => `cliente-${run}-${++n}@example.com`;

  beforeAll(async () => {
    admin = createPool({ connectionString: DATABASE_URL as string, max: 2 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = createPool({ connectionString: DATABASE_URL as string, searchPath: schema, max: 14 });
    tmp = await mkdtemp(join(tmpdir(), 'otp-mig5-'));
  });

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin?.end();
    if (tmp) await rm(tmp, { recursive: true, force: true });
  });

  it('005 applies additively on top of 001–004 (existing rows untouched) and is re-runnable', async () => {
    for (const f of ['001_init.sql', '002_whatsapp.sql', '003_analytics.sql', '004_handoff_voice.sql'])
      await copyFile(join(MIGRATIONS_DIR, f), join(tmp, f));
    expect(await migrate(pool, tmp)).toHaveLength(4);
    const at = new Date('2033-06-01T12:00:00Z');
    await pool.query(
      `INSERT INTO leads (id, contact_channel, contact_handle, stage, locale, created_at, last_activity_at)
       VALUES ('lead_pre5', 'whatsapp', '+000000001', 'new', 'es', $1, $1)`,
      [at],
    );
    await pool.query(
      `INSERT INTO threads (id, lead_id, channel, initiated_by, created_at) VALUES ('thr_pre5', 'lead_pre5', 'whatsapp', 'customer', $1)`,
      [at],
    );
    await pool.query(
      `INSERT INTO handoff_links (id, token_hash, lead_id, thread_id, reason, created_by, created_at, expires_at)
       VALUES ('hof_pre5', $1, 'lead_pre5', 'thr_pre5', 'quote', 'a', $2, $3)`,
      ['d'.repeat(64), at, new Date(at.getTime() + 3_600_000)],
    );
    await pool.query(
      `INSERT INTO outbox (id, lead_id, channel, kind, body, band, reasons, status, created_by, created_at)
       VALUES ('msg_pre5', 'lead_pre5', 'whatsapp', 'reply', 'hola', 'auto', '[]', 'sent', 'a', $1)`,
      [at],
    );
    expect(await migrate(pool)).toEqual(['005_customer_accounts.sql']);
    expect(await migrate(pool)).toEqual([]);
    // Re-runnable as plain SQL too.
    await pool.query(await readFile(join(MIGRATIONS_DIR, '005_customer_accounts.sql'), 'utf8'));
    expect(
      (await pool.query(`SELECT thread_id, customer_id, reason FROM handoff_links WHERE id = 'hof_pre5'`))
        .rows,
    ).toEqual([{ thread_id: 'thr_pre5', customer_id: null, reason: 'quote' }]);
    expect(
      (await pool.query(`SELECT contact_id, subscription_id, body FROM outbox WHERE id = 'msg_pre5'`)).rows,
    ).toEqual([{ contact_id: null, subscription_id: null, body: 'hola' }]);
    // New constraints.
    await expect(
      pool.query(
        `INSERT INTO handoff_links (id, token_hash, lead_id, reason, created_by, created_at, expires_at)
         VALUES ('hof_bad', $1, 'lead_pre5', 'account', 'a', $2, $3)`,
        ['e'.repeat(64), at, new Date(at.getTime() + 60_000)],
      ),
    ).rejects.toThrow(/handoff_links_scope_check/);
  });

  it('constraints: never auto-renew, NIT digits only, unique (NIT, domain), one receipt per charge', async () => {
    const h = await pgHarness();
    const a = await paidCustomer(h, { handle: handle(), domain: 'other-customer.test' });
    await expect(
      pool.query('UPDATE subscriptions SET auto_renew = true WHERE id = $1', [a.subscription!.id]),
    ).rejects.toThrow(/auto_renew/);
    await expect(
      pool.query(`UPDATE customers SET nit = '12-34' WHERE id = $1`, [a.customer.id]),
    ).rejects.toThrow(/nit/);
    const b = await paidCustomer(h, { handle: handle(), domain: 'other-customer.test' });
    await h.services.accounts.setBillingData(
      a.customer.id,
      { nit: '000 0000', legalName: 'Empresa Ficticia S.R.L.' },
      'board:t',
    );
    await expect(
      h.services.accounts.setBillingData(b.customer.id, { nit: '0000000' }, 'board:t'),
    ).rejects.toMatchObject({
      code: 'conflict',
    });
    const receipt = (await h.repos.invoices.listForCustomer(a.customer.id))[0]!;
    await expect(h.repos.invoices.insert({ ...receipt, id: `inv_dup_${run}` })).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(receipt.issuedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('OTP: concurrent verifications of the right code — exactly one session; wrong guesses never exceed the limit', async () => {
    const h = await pgHarness();
    const email = handle();
    await paidCustomer(h, { handle: email });
    await h.services.customerAuth.requestOtp({ email, ip: '192.0.2.20' });
    await h.services.customerAuth.flush();
    const code = /es (\d{6})/.exec(h.email.sent.at(-1)!.text)![1]!;
    const results = await Promise.all(
      Array.from({ length: 10 }, () => h.services.customerAuth.verifyOtp({ email, code, ip: '192.0.2.20' })),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);

    await h.services.customerAuth.requestOtp({ email, ip: '192.0.2.21' });
    await h.services.customerAuth.flush();
    const code2 = /es (\d{6})/.exec(h.email.sent.at(-1)!.text)![1]!;
    const wrong = code2 === '000000' ? '111111' : '000000';
    await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        h.services.customerAuth.verifyOtp({ email, code: wrong, ip: `192.0.2.${30 + i}` }),
      ),
    );
    const rows = (
      await pool.query(
        'SELECT attempts, max_attempts FROM auth_otp_challenges ORDER BY created_at DESC LIMIT 1',
      )
    ).rows;
    expect(rows[0].attempts).toBeLessThanOrEqual(rows[0].max_attempts);
    expect((await h.services.customerAuth.verifyOtp({ email, code: code2, ip: '192.0.2.99' })).ok).toBe(
      false,
    );
  });

  it('a paid order is applied exactly once under concurrency', async () => {
    const h = await pgHarness();
    const r = await quoteAndCharge(h, {
      lead: { channel: 'email', handle: handle() },
      facts: { domain: 'other-customer.test' },
      termMonths: 1,
    });
    (h.services.paymentEvents as unknown as { accounts: null }).accounts = null;
    await payQuote(h, r.quoteId);
    const outs = await Promise.allSettled(
      Array.from({ length: 6 }, () => h.services.accounts.applyPaidOrder(r.orderId)),
    );
    const fresh = outs.filter((o) => o.status === 'fulfilled' && o.value && !o.value.duplicate);
    expect(fresh).toHaveLength(1);
    const c = (await h.repos.customers.getByLead(r.leadId))!;
    expect(await h.repos.subscriptions.listForCustomer(c.id)).toHaveLength(1);
    expect(await h.repos.invoices.listForCustomer(c.id)).toHaveLength(1);
  });

  it('parity: the same account scenario gives the same results on memory and Postgres', async () => {
    const scenario = async (h: Harness, email: string) => {
      const c = await paidCustomer(h, { handle: email, termMonths: 1, quantity: 2 });
      const contact = (await h.repos.contacts.listForCustomer(c.customer.id))[0]!;
      await h.repos.contacts.markVerified(contact.id, h.clock.now());
      const q = await h.services.accounts.createRenewalQuote({
        customerId: c.customer.id,
        subscriptionId: c.subscription!.id,
        seats: 4,
        agentId: 'x',
      });
      await h.services.accounts.acceptAndCharge({ customerId: c.customer.id, quoteId: q.quote.id });
      await payQuote(h, q.quote.id);
      const sub = (await h.repos.subscriptions.get(c.subscription!.id))!;
      h.clock.set(
        new Date(boliviaDayStart(addBoliviaDays(boliviaDay(sub.expiresAt), -7)).getTime() + 16 * 3_600_000),
      );
      const rem = await h.services.renewalReminders.run({ dryRun: false });
      const ov = await h.services.accounts.overview(c.customer.id);
      return {
        customer: {
          status: ov.customer.status,
          domain: ov.customer.primaryDomain,
          legalName: ov.customer.legalName,
        },
        subs: ov.subscriptions.map((s) => ({
          seats: s.seats,
          term: s.termMonths,
          status: s.status,
          sku: s.productSku,
          span: s.expiresAt.getTime() - s.startsAt.getTime(),
          renewed: s.lastRenewalOrderId === q.order.id,
        })),
        docs: ov.invoices.map((i) => [i.kind, i.issuedOn]),
        contacts: ov.contacts.map((x) => [x.kind, x.role, x.verifiedAt !== null]),
        links: (await Promise.all([c.orderId, q.order.id].map((id) => h.repos.orderLinks.get(id)))).map(
          (l) => l?.effect,
        ),
        reminders: rem.items.map((i) => [i.milestoneDays, i.channel, i.status, i.band]),
        expiring: (
          await h.repos.subscriptions.listExpiringBetween(
            h.clock.now(),
            new Date(h.clock.now().getTime() + 31 * 86_400_000),
            10,
          )
        ).map((s) => s.id === c.subscription!.id),
      };
    };
    const start = freshClock().now();
    const mem = await scenario(await createHarness({ clock: new ManualClock(start) }), 'cliente@example.com');
    const pgr = await scenario(await pgHarness(new ManualClock(start)), handle());
    expect(pgr).toEqual(mem);
    expect(mem.subs[0]!.seats).toBe(4);
    expect(mem.links).toEqual(['subscription_created', 'subscription_extended']);
  });

  it('erasure respects foreign keys: sessions, reminders, outbox, contacts, links go; invoices stay', async () => {
    const h = await pgHarness();
    const email = handle();
    const c = await paidCustomer(h, { handle: email, termMonths: 1 });
    await h.services.customerAuth.requestOtp({ email, ip: '192.0.2.40' });
    await h.services.customerAuth.flush();
    const code = /es (\d{6})/.exec(h.email.sent.at(-1)!.text)![1]!;
    expect((await h.services.customerAuth.verifyOtp({ email, code, ip: '192.0.2.40' })).ok).toBe(true);
    const link = await h.services.accounts.createAgentHandoff(c.customer.id);
    const cid = `conv_${run}_erasure`;
    const res = await h.executor.execute(
      h.as('web_attention'),
      'resume_handoff',
      { token: new URL(link.url).searchParams.get('h') },
      'c',
      cid,
    );
    expect(res.ok).toBe(true);
    h.clock.set(
      new Date(
        boliviaDayStart(addBoliviaDays(boliviaDay(c.subscription!.expiresAt), -15)).getTime() +
          16 * 3_600_000,
      ),
    );
    expect((await h.services.renewalReminders.run({ dryRun: false })).items).toHaveLength(1);
    await h.services.privacy.eraseSubject(c.leadId);
    const count = async (sql: string) => Number((await pool.query(sql, [c.customer.id])).rows[0].n);
    expect(await count('SELECT COUNT(*) AS n FROM customer_contacts WHERE customer_id = $1')).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM customer_sessions WHERE customer_id = $1')).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM web_conversation_links WHERE customer_id = $1')).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM handoff_links WHERE customer_id = $1')).toBe(0);
    expect(
      await count(
        'SELECT COUNT(*) AS n FROM renewal_reminders r JOIN subscriptions s ON s.id = r.subscription_id WHERE s.customer_id = $1',
      ),
    ).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM invoices WHERE customer_id = $1')).toBe(1);
    expect(await h.repos.customers.get(c.customer.id)).toMatchObject({
      status: 'closed',
      primaryDomain: null,
    });
    const dump = JSON.stringify(
      (
        await pool.query(
          'SELECT * FROM customers c LEFT JOIN subscriptions s ON s.customer_id = c.id WHERE c.id = $1',
          [c.customer.id],
        )
      ).rows,
    );
    expect(dump).not.toContain(email);
    expect(dump).not.toContain('example-customer.test');
  });
});
