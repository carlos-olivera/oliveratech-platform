import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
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
  invoiceTrail,
  payQuote,
  TEST_RC_COSTS,
  TEST_RC_PLANS,
  settleDiscountStep,
  verifyLeadContact,
} from '../helpers/harness.js';

/**
 * Migration 008 and the reseller provider balance gate on Postgres: additive on top of 001–007 (SIAT invoicing),
 * re-runnable, append-only reseller provider ledger, and the race-safety that the in-memory adapter can only
 * emulate — two service instances (separate in-process serializers) on one database must still never
 * reserve the same dollars twice or activate an order twice. Runs only with DATABASE_URL; every scenario
 * gets a fresh schema dropped afterwards.
 */
const DATABASE_URL = process.env.DATABASE_URL;

describe.skipIf(!DATABASE_URL)('Reseller provider balance gate on Postgres (integration)', () => {
  const run = randomBytes(4).toString('hex');
  let admin: pg.Pool;
  const pools: pg.Pool[] = [];
  const schemas: string[] = [];
  let tmp: string;
  let n = 0;

  beforeAll(async () => {
    admin = createPool({ connectionString: DATABASE_URL as string, max: 2 });
    tmp = await mkdtemp(join(tmpdir(), 'otp-mig8-'));
  });

  afterAll(async () => {
    for (const p of pools) await p.end();
    for (const s of schemas) await admin?.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
    await admin?.end();
    if (tmp) await rm(tmp, { recursive: true, force: true });
  });

  async function freshPool(migrated = true) {
    const schema = `it_rc_${run}_${++n}`;
    schemas.push(schema);
    await admin.query(`CREATE SCHEMA ${schema}`);
    const pool = createPool({ connectionString: DATABASE_URL as string, searchPath: schema, max: 12 });
    pools.push(pool);
    if (migrated) await migrate(pool);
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
  async function newQuote(h: Harness) {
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
    await h.call('sales', 'accept_quote_terms', {
      order_id: q.data.order_id,
      quote_id: q.data.quote.quote_id,
      accepted_policies: q.data.quote.policies_to_disclose,
    });
    return { orderId: q.data.order_id as string, quoteId: q.data.quote.quote_id as string, data: q.data };
  }

  async function paidOrder(h: Harness) {
    const q = await newQuote(h);
    if (q.data.fulfillment_mode === 'pending_balance')
      await h.call('sales', 'accept_activation_notice', {
        order_id: q.orderId,
        quote_id: q.quoteId,
        accepted: true,
      });
    await confirmContact(h, q.orderId);
    await settleDiscountStep(h, q.quoteId);
    const c = await h.call('sales', 'issue_charge', { quote_id: q.quoteId });
    if (!c.ok) throw new Error(JSON.stringify(c.error));
    const values = { domain: 'example-customer.test', adminEmail: 'admin@example-customer.test' };
    await h.call('sales', 'confirm_provisioning_data', {
      order_id: q.orderId,
      values,
      read_back_values: values,
    });
    await payQuote(h, q.quoteId);
    await h.services.rc?.flush();
    return q;
  }

  it('008 applies on top of 001–007 (SIAT invoicing) and is re-runnable', async () => {
    const pool = await freshPool(false);
    const dir = join(tmp, 'm');
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir);
    for (const f of [
      '001_init.sql',
      '002_whatsapp.sql',
      '003_analytics.sql',
      '004_handoff_voice.sql',
      '005_customer_accounts.sql',
      '006_invoice_billing_identity.sql',
      '007_siat_invoicing.sql',
    ])
      await copyFile(join(MIGRATIONS_DIR, f), join(dir, f));
    expect(await migrate(pool, dir)).toHaveLength(7);
    const at = new Date('2026-03-01T12:00:00Z');
    await pool.query(
      `INSERT INTO leads (id, contact_channel, contact_handle, stage, locale, created_at, last_activity_at)
       VALUES ('lead_pre8', 'email', 'cliente@example.com', 'new', 'es', $1, $1)`,
      [at],
    );
    await pool.query(
      `INSERT INTO orders (id, lead_id, product_type, sku, operation, quantity, term_months, facts, state, created_by, created_at, updated_at)
       VALUES ('ord_pre8', 'lead_pre8', 'workspace', 'ws-starter', 'new', 1, 1, '{}', 'paid', 'a', $1, $1)`,
      [at],
    );
    await expect(
      pool.query(`UPDATE orders SET state = 'awaiting_balance' WHERE id = 'ord_pre8'`),
    ).rejects.toThrow();
    await copyFile(join(MIGRATIONS_DIR, '008_rc_balance.sql'), join(dir, '008_rc_balance.sql'));
    expect(await migrate(pool, dir)).toEqual(['008_rc_balance.sql']);
    expect(await migrate(pool, dir)).toEqual([]);
    await pool.query(await readFile(join(MIGRATIONS_DIR, '008_rc_balance.sql'), 'utf8'));
    // Existing rows untouched; the new state is accepted.
    expect((await pool.query(`SELECT state FROM orders WHERE id = 'ord_pre8'`)).rows[0]?.state).toBe('paid');
    await pool.query(`UPDATE orders SET state = 'awaiting_balance' WHERE id = 'ord_pre8'`);
    await expect(pool.query(`UPDATE orders SET state = 'bogus' WHERE id = 'ord_pre8'`)).rejects.toThrow();
    expect((await pool.query('SELECT count(*)::int AS c FROM rc_balance_state')).rows[0]?.c).toBe(1);

    // Append-only reseller provider ledger; one attempt per order.
    const ins = (id: string, kind: string) =>
      pool.query(
        `INSERT INTO rc_ledger (id, order_id, kind, currency, amount_minor, created_by, created_at) VALUES ($1, 'ord_pre8', $2, 'BOB', 1, 't', now())`,
        [id, kind],
      );
    await ins('rcl_a', 'rc_order_attempt');
    await expect(ins('rcl_b', 'rc_order_attempt')).rejects.toThrow();
    await expect(pool.query(`UPDATE rc_ledger SET amount_minor = 2`)).rejects.toThrow(/append-only/);
    await expect(pool.query(`DELETE FROM rc_ledger`)).rejects.toThrow(/append-only/);
    // Currency is explicit on every ledger row.
    await expect(
      pool.query(
        `INSERT INTO rc_ledger (id, order_id, kind, currency, amount_minor, created_by, created_at) VALUES ('rcl_c', 'ord_pre8', 'reservation', 'BOLIVIANOS', 1, 't', now())`,
      ),
    ).rejects.toThrow();
  });

  it('fits path on Postgres: reservation, single reseller provider order, consumed reservation, ledger rows', async () => {
    const pool = await freshPool();
    const client = fakeRc(100_00);
    const h = await pgHarness(pool, client, new ManualClock('2026-03-10T12:00:00.000Z'));
    const q = await paidOrder(h);
    expect((await h.repos.orders.get(q.orderId))?.state).toBe('active');
    expect(client.calls).toHaveLength(1);
    expect((await h.repos.rc.getReservation(q.orderId))?.status).toBe('consumed');
    expect((await h.repos.rc.listLedgerForOrder(q.orderId)).map((e) => e.kind)).toEqual([
      'reservation',
      'rc_order_attempt',
      'rc_debit',
      'balance_snapshot',
    ]);
    expect(await invoiceTrail(h, q.quoteId)).toEqual({ jobs: 0, tasks: 1 });
    await h.services.fulfillment.advance(q.orderId);
    expect(client.calls).toHaveLength(1);
  });

  it('two service instances racing for the last centavos: exactly one reservation (row lock)', async () => {
    const pool = await freshPool();
    const client = fakeRc(30_00);
    const clock = new ManualClock('2026-03-10T12:00:00.000Z');
    const h1 = await pgHarness(pool, client, clock);
    const h2 = await pgHarness(pool, client, clock, false);
    const quotes = await Promise.all([newQuote(h1), newQuote(h2), newQuote(h1), newQuote(h2)]);
    expect(quotes.map((q) => q.data.fulfillment_mode).filter((m) => m === 'reserved')).toHaveLength(1);
    expect(await h1.repos.rc.sumActiveReservations(clock.now(), 'BOB')).toBe(2640);
  });

  it('sums never mix currencies: a reservation has its gate currency; awaiting totals by currency', async () => {
    const pool = await freshPool();
    const client = fakeRc(1_000_00);
    const clock = new ManualClock('2026-03-10T12:00:00.000Z');
    const h = await pgHarness(pool, client, clock);
    const a = await newQuote(h);
    const b = await newQuote(h);
    expect([a.data.fulfillment_mode, b.data.fulfillment_mode]).toEqual(['reserved', 'reserved']);
    client.setBalance(0);
    await paidOrder(h); // BOB awaiting 26.40
    // A row kept from a period with another account currency (never restated).
    await pool.query(`UPDATE rc_order_gates SET currency = 'USD' WHERE order_id = $1`, [b.orderId]);
    const now = clock.now();
    expect(await h.repos.rc.sumActiveReservations(now, 'BOB')).toBe(2640);
    expect(await h.repos.rc.sumActiveReservations(now, 'USD')).toBe(2640);
    expect(await h.repos.rc.sumActiveReservations(now, 'USD', b.orderId)).toBe(0);
    expect(await h.repos.rc.reservationTotals('USD')).toEqual([
      { status: 'active', count: 1, sumMinor: 2640 },
    ]);
    expect(await h.repos.rc.awaitingBalanceTotals('BOB')).toEqual({ count: 1, sumRequiredMinor: 2640 });
    expect(await h.repos.rc.awaitingBalanceTotals('USD')).toEqual({ count: 0, sumRequiredMinor: 0 });
  });

  it('concurrent release runs on two instances never double-activate (SKIP LOCKED + attempt row)', async () => {
    const pool = await freshPool();
    const client = fakeRc(0);
    const clock = new ManualClock('2026-03-10T12:00:00.000Z');
    const h1 = await pgHarness(pool, client, clock);
    const h2 = await pgHarness(pool, client, clock, false);
    const orders = [];
    for (let i = 0; i < 3; i++) {
      orders.push(await paidOrder(h1));
      clock.advanceMs(60_000);
    }
    for (const o of orders) expect((await h1.repos.orders.get(o.orderId))?.state).toBe('awaiting_balance');
    client.setBalance(100_00);
    const runs = await Promise.all([
      h1.services.rcRelease!.releasePending(),
      h2.services.rcRelease!.releasePending(),
      h1.services.rcRelease!.releasePending(),
      h2.services.rcRelease!.releasePending(),
    ]);
    const activated = runs.flatMap((r) => r.activated.map((x) => x.ref)).sort();
    expect(activated).toEqual(orders.map((o) => o.orderId).sort());
    expect(client.calls).toHaveLength(3);
    expect(client.placedOrders).toBe(3);
    for (const o of orders) {
      expect((await h1.repos.orders.get(o.orderId))?.state).toBe('active');
      expect(
        (await h1.repos.rc.listLedgerForOrder(o.orderId)).filter((e) => e.kind === 'rc_debit'),
      ).toHaveLength(1);
    }
  });

  it('SLA breach handled once across instances; low-balance claim once per 12 h', async () => {
    const pool = await freshPool();
    const client = fakeRc(0);
    const clock = new ManualClock('2026-03-10T12:00:00.000Z');
    const h1 = await pgHarness(pool, client, clock);
    const h2 = await pgHarness(pool, client, clock, false);
    const a = await paidOrder(h1);
    clock.advanceHours(3);
    const [r1, r2] = await Promise.all([
      h1.services.rcRelease!.slaCheck(),
      h2.services.rcRelease!.slaCheck(),
    ]);
    expect([...r1.notified, ...r2.notified]).toEqual([a.orderId]);
    const tasks = (await h1.repos.boardTasks.listOpen()).filter((t) => t.kind === 'refund_option');
    expect(tasks.map((t) => t.orderId)).toEqual([a.orderId]);

    // The low-balance alert was already claimed when the order went awaiting_balance (balance 0, 3 h ago):
    // the next claim is possible 12 h after that one.
    expect(await h1.repos.rc.claimAlert('balance_low', clock.now(), 12 * 3_600_000)).toBe(false);
    const at = new Date(clock.now().getTime() + 9 * 3_600_000);
    const claims = await Promise.all([
      h1.repos.rc.claimAlert('balance_low', at, 12 * 3_600_000),
      h2.repos.rc.claimAlert('balance_low', at, 12 * 3_600_000),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(
      await h1.repos.rc.claimAlert('balance_low', new Date(at.getTime() + 11 * 3_600_000), 12 * 3_600_000),
    ).toBe(false);
    expect(
      await h1.repos.rc.claimAlert('balance_low', new Date(at.getTime() + 12 * 3_600_000), 12 * 3_600_000),
    ).toBe(true);
  });
});
