import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeResellerProviderClient } from '../../src/adapters/reseller-provider/fake-client.js';
import { createPool, migrate, MIGRATIONS_DIR } from '../../src/adapters/postgres/db.js';
import { createPgRepos, pgTx } from '../../src/adapters/postgres/repos.js';
import { ManualClock } from '../../src/domain/clock.js';
import {
  confirmContact,
  createHarness,
  type Harness,
  payQuote,
  TEST_RC_COSTS,
  TEST_RC_PLANS,
  settleDiscountStep,
  verifyLeadContact,
} from '../helpers/harness.js';

/**
 * Migration 010 (`order_notices`) and the licence-active notice on Postgres: exactly once per order across two
 * service instances (unique row written in the activation transaction, SKIP LOCKED claim with a lease), the
 * crash-after-commit sweep, and the stalled-activation query. Runs only with DATABASE_URL; fresh schema per
 * scenario, dropped afterwards. Fixture data only.
 */
const DATABASE_URL = process.env.DATABASE_URL;

describe.skipIf(!DATABASE_URL)('licence-active notices on Postgres (integration)', () => {
  const run = randomBytes(4).toString('hex');
  let admin: pg.Pool;
  const pools: pg.Pool[] = [];
  const schemas: string[] = [];
  let n = 0;

  beforeAll(() => {
    admin = createPool({ connectionString: DATABASE_URL as string, max: 2 });
  });

  afterAll(async () => {
    for (const p of pools) await p.end();
    for (const s of schemas) await admin?.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
    await admin?.end();
  });

  async function freshPool() {
    const schema = `it_ntc_${run}_${++n}`;
    schemas.push(schema);
    await admin.query(`CREATE SCHEMA ${schema}`);
    const pool = createPool({ connectionString: DATABASE_URL as string, searchPath: schema, max: 12 });
    pools.push(pool);
    await migrate(pool);
    return pool;
  }

  const fakeRc = (balance: number) =>
    new FakeResellerProviderClient(balance, (req) => {
      const sku = Object.keys(TEST_RC_PLANS).find((k) => TEST_RC_PLANS[k] === req.planId) ?? '';
      return (TEST_RC_COSTS[sku] ?? 0) * req.seats * req.months;
    });

  const pgHarness = (pool: pg.Pool, client: FakeResellerProviderClient, clock: ManualClock, seedKb = true) =>
    createHarness({
      repos: createPgRepos(pool, { pool, inTx: false }),
      tx: pgTx(pool),
      clock,
      seedKb,
      rc: { client },
    });

  let seq = 0;
  async function paidOrder(h: Harness) {
    const lead = await h.call('sales', 'upsert_lead', {
      channel: 'email',
      handle: `cliente+${run}-${++seq}@example.com`,
    });
    await verifyLeadContact(h, lead.data.lead_id, 'sales');
    const q = await h.call('sales', 'create_quote', {
      lead_id: lead.data.lead_id,
      product_type: 'workspace',
      sku: 'ws-starter',
      quantity: 2,
      term_months: 12,
      facts: { domain: 'example-customer.test' },
    });
    if (!q.ok) throw new Error(JSON.stringify(q.error));
    const orderId = q.data.order_id as string;
    const quoteId = q.data.quote.quote_id as string;
    await h.call('sales', 'accept_quote_terms', {
      order_id: orderId,
      quote_id: quoteId,
      accepted_policies: q.data.quote.policies_to_disclose,
    });
    if (q.data.fulfillment_mode === 'pending_balance')
      await h.call('sales', 'accept_activation_notice', {
        order_id: orderId,
        quote_id: quoteId,
        accepted: true,
      });
    await confirmContact(h, orderId);
    await settleDiscountStep(h, quoteId);
    const c = await h.call('sales', 'issue_charge', { quote_id: quoteId });
    if (!c.ok) throw new Error(JSON.stringify(c.error));
    const values = { domain: 'example-customer.test', adminEmail: 'admin@example-customer.test' };
    await h.call('sales', 'confirm_provisioning_data', {
      order_id: orderId,
      values,
      read_back_values: values,
    });
    await payQuote(h, quoteId);
    await h.services.rc?.flush();
    return { orderId, quoteId };
  }

  const mails = (...hs: Harness[]) =>
    hs.flatMap((h) => h.email.sent.filter((m) => m.tag === 'rc_license_active'));

  it('010 is re-runnable; one notice row per (order, kind) enforced by the database', async () => {
    const pool = await freshPool();
    expect(await migrate(pool)).toEqual([]);
    await pool.query(await readFile(join(MIGRATIONS_DIR, '010_order_notices.sql'), 'utf8'));
    const client = fakeRc(100_00);
    const h = await pgHarness(pool, client, new ManualClock('2026-03-10T12:00:00.000Z'));
    const o = await paidOrder(h);
    expect((await h.repos.orders.get(o.orderId))?.state).toBe('active');
    const row = await h.repos.orderNotices.get(o.orderId, 'license_active');
    expect(row).toMatchObject({ status: 'done', attempts: 1, emailOutcome: 'sent' });
    await expect(
      pool.query(
        `INSERT INTO order_notices (id, order_id, kind, status, next_attempt_at, created_at, updated_at)
         VALUES ('ntc_dup', $1, 'license_active', 'pending', now(), now(), now())`,
        [o.orderId],
      ),
    ).rejects.toThrow();
    await expect(
      pool.query(
        `INSERT INTO order_notices (id, order_id, kind, status, next_attempt_at, created_at, updated_at)
         VALUES ('ntc_bad', $1, 'other', 'pending', now(), now(), now())`,
        [o.orderId],
      ),
    ).rejects.toThrow();
    // Only ids and reason codes are stored.
    const stored = JSON.stringify((await pool.query('SELECT * FROM order_notices')).rows);
    expect(stored).not.toMatch(/@|example-customer/);
    expect(mails(h)).toHaveLength(1);
  });

  it('two instances: release on both notifies each order once; crash leftovers swept once', async () => {
    const pool = await freshPool();
    const client = fakeRc(0);
    const clock = new ManualClock('2026-03-10T12:00:00.000Z');
    const h1 = await pgHarness(pool, client, clock);
    const h2 = await pgHarness(pool, client, clock, false);
    const orders = [await paidOrder(h1), await paidOrder(h1)];
    for (const o of orders) expect((await h1.repos.orders.get(o.orderId))?.state).toBe('awaiting_balance');
    client.setBalance(100_00);
    await Promise.all([h1.services.rcRelease!.releasePending(), h2.services.rcRelease!.releasePending()]);
    expect(mails(h1, h2)).toHaveLength(2);
    await Promise.all([h1.services.licenseNotices!.sweep(), h2.services.licenseNotices!.sweep()]);
    expect(mails(h1, h2)).toHaveLength(2);

    // Crash after the activation commit on instance 1: both instances sweep concurrently, one sends.
    const n1 = h1.services.licenseNotices!;
    n1.afterActive = async () => undefined;
    const o3 = await paidOrder(h1);
    expect((await h1.repos.orders.get(o3.orderId))?.state).toBe('active');
    expect((await h1.repos.orderNotices.get(o3.orderId, 'license_active'))?.status).toBe('pending');
    await Promise.all([n1.sweep(), h2.services.licenseNotices!.sweep(), n1.sweep()]);
    expect(mails(h1, h2)).toHaveLength(3);
    expect((await h1.repos.orderNotices.get(o3.orderId, 'license_active'))?.status).toBe('done');
  });

  it('stalled activation: a confirmed paid order left behind by a crash is listed and resumed once', async () => {
    const pool = await freshPool();
    const client = fakeRc(100_00);
    const clock = new ManualClock('2026-03-10T12:00:00.000Z');
    const h1 = await pgHarness(pool, client, clock);
    const h2 = await pgHarness(pool, client, clock, false);
    const f = h1.services.fulfillment;
    const advance = f.advance.bind(f);
    f.advance = async (id: string) => (await h1.repos.orders.get(id))!;
    const o = await paidOrder(h1);
    f.advance = advance;
    expect((await h1.repos.orders.get(o.orderId))?.state).toBe('paid');
    expect(await h1.repos.orders.listStalledForAdvance(clock.now(), 10)).toEqual([]);
    clock.advanceMs(11 * 60_000);
    expect(
      await h1.repos.orders.listStalledForAdvance(new Date(clock.now().getTime() - 600_000), 10),
    ).toEqual([o.orderId]);
    await Promise.all([f.resumeStalled(), h2.services.fulfillment.resumeStalled()]);
    expect((await h1.repos.orders.get(o.orderId))?.state).toBe('active');
    expect(client.calls).toHaveLength(1);
    expect(mails(h1, h2)).toHaveLength(1);
  });
});
