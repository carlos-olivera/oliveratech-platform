import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeResellerProviderClient } from '../../src/adapters/reseller-provider/fake-client.js';
import { createPool, migrate, MIGRATIONS_DIR } from '../../src/adapters/postgres/db.js';
import { createPgRepos, pgTx } from '../../src/adapters/postgres/repos.js';
import { ManualClock } from '../../src/domain/clock.js';
import { StaticDnsResolver } from '../../src/products/workspace/index.js';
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
 * Migration 012 (`workspace_setups`) and the Workspace admin setup on Postgres: additive and re-runnable, one
 * row per order enforced by the database, the SKIP LOCKED claim with a lease across two service instances
 * (admin add called once), and the guarded transitions. Runs only with DATABASE_URL; fresh schema per
 * scenario, dropped afterwards. Fixture data only.
 */
const DATABASE_URL = process.env.DATABASE_URL;
const DOMAIN = 'example-customer.test';
/** Contact e-mail of the contact step (order_contacts), different from the lead's e-mail handle. */
const STORED_CONTACT = 'ana.personal@example.org';

describe.skipIf(!DATABASE_URL)('workspace admin setup on Postgres (integration)', () => {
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
    const schema = `it_wss_${run}_${++n}`;
    schemas.push(schema);
    await admin.query(`CREATE SCHEMA ${schema}`);
    const pool = createPool({ connectionString: DATABASE_URL as string, searchPath: schema, max: 12 });
    pools.push(pool);
    await migrate(pool);
    return pool;
  }

  const fakeRc = () =>
    new FakeResellerProviderClient(100_00, (req) => {
      const sku = Object.keys(TEST_RC_PLANS).find((k) => TEST_RC_PLANS[k] === req.planId) ?? '';
      return (TEST_RC_COSTS[sku] ?? 0) * req.seats * req.months;
    });

  const pgHarness = (pool: pg.Pool, client: FakeResellerProviderClient, clock: ManualClock, seedKb = true) =>
    createHarness({
      repos: createPgRepos(pool, { pool, inTx: false }),
      tx: pgTx(pool),
      clock,
      seedKb,
      rc: {
        client,
        adminSetup: {
          dns: new StaticDnsResolver({ [DOMAIN]: { ns: ['ns1.example.test'] } }),
          maxAttempts: 5,
          backoffBaseMs: 60_000,
          noticeMaxAttempts: 5,
        },
      },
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
      facts: { domain: DOMAIN },
    });
    if (!q.ok) throw new Error(JSON.stringify(q.error));
    const orderId = q.data.order_id as string;
    const quoteId = q.data.quote.quote_id as string;
    await h.call('sales', 'accept_quote_terms', {
      order_id: orderId,
      quote_id: quoteId,
      accepted_policies: q.data.quote.policies_to_disclose,
    });
    const values = {
      domain: DOMAIN,
      adminEmail: `admin@${DOMAIN}`,
      adminFirstName: 'Ana',
      adminLastName: 'Pérez',
    };
    expect(
      (
        await h.call('sales', 'confirm_provisioning_data', {
          order_id: orderId,
          values,
          read_back_values: values,
        })
      ).ok,
    ).toBe(true);
    await confirmContact(h, orderId, { contact_email: STORED_CONTACT });
    await settleDiscountStep(h, quoteId);
    const c = await h.call('sales', 'issue_charge', { quote_id: quoteId });
    if (!c.ok) throw new Error(JSON.stringify(c.error));
    await payQuote(h, quoteId);
    await h.services.rc?.flush();
    return { orderId, quoteId };
  }

  it('012 is re-runnable; one setup row per order enforced by the database; no PII columns', async () => {
    const pool = await freshPool();
    expect(await migrate(pool)).toEqual([]);
    await pool.query(await readFile(join(MIGRATIONS_DIR, '012_workspace_setups.sql'), 'utf8'));
    const client = fakeRc();
    const h = await pgHarness(pool, client, new ManualClock('2026-03-10T12:00:00.000Z'));
    const o = await paidOrder(h);
    expect(client.adminCalls).toHaveLength(1);
    // The order contact stored by the contact step (order_contacts on Postgres) is the admin alternate e-mail
    // and receives the account-created notice.
    expect(client.adminCalls[0]?.alternateEmail).toBe(STORED_CONTACT);
    expect(h.email.sent.filter((m) => m.tag === 'workspace_account_created').map((m) => m.to)).toEqual([
      STORED_CONTACT,
    ]);
    const row = await h.repos.workspaceSetups.get(o.orderId);
    expect(row).toMatchObject({
      status: 'awaiting_domain_verification',
      attempts: 1,
      noticeAttempts: 1,
      providerCurrentStatus: 'Active',
      providerOrderStatus: 'FETCHING_TOKEN',
      lockToken: null,
    });
    expect(row?.noticeSentAt).toBeInstanceOf(Date);
    await expect(
      pool.query(
        `INSERT INTO workspace_setups (order_id, rc_order_id, status, created_at, updated_at)
         VALUES ($1, 'x', 'admin_pending', now(), now())`,
        [o.orderId],
      ),
    ).rejects.toThrow();
    await expect(
      pool.query(`UPDATE workspace_setups SET status = 'bogus' WHERE order_id = $1`, [o.orderId]),
    ).rejects.toThrow();
    const cols = (
      await pool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns WHERE table_name = 'workspace_setups'
           AND table_schema = current_schema()`,
      )
    ).rows.map((r) => r.column_name);
    expect(cols.filter((c) => /name|email|password|message/.test(c))).toEqual([]);

    // Guarded helpers.
    const at = new Date('2026-03-11T12:00:00.000Z');
    expect(await h.repos.workspaceSetups.markOnce(o.orderId, 'reminder24hSentAt', at)).toBe(true);
    expect(await h.repos.workspaceSetups.markOnce(o.orderId, 'reminder24hSentAt', at)).toBe(false);
    expect(await h.repos.workspaceSetups.transition(o.orderId, 'admin_pending', 'active', at)).toBe(false);
    expect(
      await h.repos.workspaceSetups.transition(o.orderId, 'awaiting_domain_verification', 'active', at),
    ).toBe(true);
    expect((await h.repos.workspaceSetups.listAwaitingDomain(10)).map((x) => x.orderId)).toEqual([]);
    expect((await h.repos.workspaceSetups.listForOrders([o.orderId])).map((x) => x.status)).toEqual([
      'active',
    ]);
  });

  it('two service instances, concurrent triggers after a crash: admin add called once (SKIP LOCKED + lease)', async () => {
    const pool = await freshPool();
    const client = fakeRc();
    const clock = new ManualClock('2026-03-10T12:00:00.000Z');
    const a = await pgHarness(pool, client, clock);
    const b = await pgHarness(pool, client, clock, false);
    const setupA = a.services.workspaceSetup!;
    const original = setupA.afterActive.bind(setupA);
    setupA.afterActive = async () => undefined; // crash right after the activation commit
    const o = await paidOrder(a);
    expect(await a.repos.workspaceSetups.get(o.orderId)).toMatchObject({
      status: 'admin_pending',
      attempts: 0,
    });
    setupA.afterActive = original;
    await Promise.all([
      setupA.sweep(),
      b.services.workspaceSetup!.sweep(),
      setupA.afterActive(o.orderId),
      b.services.workspaceSetup!.afterActive(o.orderId),
    ]);
    expect(client.adminCalls).toHaveLength(1);
    expect((await a.repos.workspaceSetups.get(o.orderId))?.status).toBe('awaiting_domain_verification');
    expect(
      [...a.email.sent, ...b.email.sent].filter((m) => m.tag === 'workspace_account_created'),
    ).toHaveLength(1);
  });
});
