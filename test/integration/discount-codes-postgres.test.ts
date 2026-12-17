import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool, migrate, MIGRATIONS_DIR } from '../../src/adapters/postgres/db.js';
import { createPgRepos, pgTx } from '../../src/adapters/postgres/repos.js';
import { ManualClock } from '../../src/domain/clock.js';
import {
  confirmContact,
  createHarness,
  type Harness,
  payQuote,
  verifyContactEmail,
} from '../helpers/harness.js';
import { TEST_BOB_PRICES } from '../helpers/invoicing.js';

/**
 * Migration 015 (`discount_codes`, `discount_code_events`, `quotes.discount_code_id` / `original_amount_minor`) on
 * Postgres: checks and the append-only trail, the repository's conditional updates under real concurrency (exactly
 * one winner), the quote row lock against a concurrent charge insert, and apply → QR → payment → used. Runs only with
 * DATABASE_URL; fresh schema, dropped afterwards. Fixture data only (fake codes TEST1/FAKE2/DEMO123, fictitious BOB
 * test prices: Starter 3 users × 12 months = Bs 2.988,00, fixed total Bs 2.400,00).
 */
const DATABASE_URL = process.env.DATABASE_URL;
const FIXED = 240_000;
const LIST_3_ANNUAL = 8300 * 3 * 12;
const DOMAIN = 'example-customer.test';

describe.skipIf(!DATABASE_URL)('discount codes on Postgres (integration)', () => {
  const schema = `it_dsc_${randomBytes(5).toString('hex')}`;
  let admin: pg.Pool;
  let pool: pg.Pool;
  let h: Harness;
  const clock = new ManualClock('2026-12-16T14:00:00.000Z');

  beforeAll(async () => {
    admin = createPool({ connectionString: DATABASE_URL as string, max: 2 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = createPool({ connectionString: DATABASE_URL as string, searchPath: schema, max: 8 });
    await migrate(pool);
    h = await createHarness({
      repos: createPgRepos(pool, { pool, inTx: false }),
      tx: pgTx(pool),
      clock,
      prices: TEST_BOB_PRICES,
    });
  });

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin?.end();
  });

  const newCode = (code: string) =>
    h.services.discountCodes.create({
      code,
      planSku: 'ws-starter',
      termMonths: 12,
      seats: 3,
      finalAmountMinor: FIXED,
      actor: 'it-owner',
    });

  /** Lead → verified e-mail → quote (Starter, 3 users, 12 months) → terms → invoice choice → contact (no QR yet). */
  async function readyQuote(handle: string) {
    const lead = await h.call('sales', 'upsert_lead', { channel: 'email', handle });
    const leadId = lead.data.lead_id as string;
    await verifyContactEmail(h, leadId, handle);
    const q = await h.call('sales', 'create_quote', {
      lead_id: leadId,
      product_type: 'workspace',
      sku: 'ws-starter',
      quantity: 3,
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
    await h.call('sales', 'set_billing_details', { order_id: orderId, invoice_requested: false });
    await confirmContact(h, orderId);
    return { leadId, orderId, quoteId };
  }

  const uniqueHandle = (p: string) => `${p}.${randomBytes(3).toString('hex')}@example.com`;

  it('015 is re-runnable; checks hold; the audit trail is append-only', async () => {
    await pool.query(await readFile(join(MIGRATIONS_DIR, '015_discount_codes.sql'), 'utf8'));
    const insert = (id: string, code: string) =>
      pool.query(
        `INSERT INTO discount_codes (id, code, product_type, plan_sku, term_months, seats, final_amount_minor, currency,
           status, created_by, created_at, updated_at)
         VALUES ($1, $2, 'workspace', 'ws-starter', 12, 3, $3, 'BOB', 'active', 'it', now(), now())`,
        [id, code, FIXED],
      );
    await expect(insert('dsc_bad1', 'lower1')).rejects.toThrow();
    await expect(insert('dsc_bad2', 'AB')).rejects.toThrow();
    // A reservation without order/quote/time, or less than 1 centavo per seat: refused.
    await expect(
      pool.query(
        `INSERT INTO discount_codes (id, code, product_type, plan_sku, term_months, seats, final_amount_minor, currency,
           status, created_by, created_at, updated_at)
         VALUES ('dsc_bad3', 'DEMO123', 'workspace', 'ws-starter', 12, 3, $1, 'BOB', 'reserved', 'it', now(), now())`,
        [FIXED],
      ),
    ).rejects.toThrow();
    await expect(
      pool.query(
        `INSERT INTO discount_codes (id, code, product_type, plan_sku, term_months, seats, final_amount_minor, currency,
           status, created_by, created_at, updated_at)
         VALUES ('dsc_bad4', 'DEMO123', 'workspace', 'ws-starter', 12, 3, 2, 'BOB', 'active', 'it', now(), now())`,
      ),
    ).rejects.toThrow();
    const created = await newCode('DEMO123');
    await expect(newCode('demo123')).rejects.toMatchObject({ code: 'duplicate_code', status: 409 });
    await expect(
      pool.query(`UPDATE discount_code_events SET reason = 'x' WHERE code_id = $1`, [created.id]),
    ).rejects.toThrow(/append-only/);
    await expect(
      pool.query(`DELETE FROM discount_code_events WHERE code_id = $1`, [created.id]),
    ).rejects.toThrow(/append-only/);
  });

  it('016 is re-runnable; the discount step gates the agent QR until decline_discount_code; first time kept', async () => {
    await pool.query(await readFile(join(MIGRATIONS_DIR, '016_discount_step.sql'), 'utf8'));
    const a = await readyQuote(uniqueHandle('step'));
    const refused = await h.call('sales', 'issue_charge', { quote_id: a.quoteId });
    expect(refused.error.code).toBe('discount_step_required');
    expect(await h.repos.charges.getByQuote(a.quoteId)).toBeNull();
    expect((await h.call('sales', 'decline_discount_code', { quote_id: a.quoteId })).data.declined).toBe(
      true,
    );
    const first = (await h.repos.quotes.get(a.quoteId))?.discountStepDoneAt;
    expect(first).toBeInstanceOf(Date);
    await h.repos.quotes.markDiscountStepDone(a.quoteId, new Date(first!.getTime() + 60_000));
    expect((await h.repos.quotes.get(a.quoteId))?.discountStepDoneAt?.getTime()).toBe(first!.getTime());
    expect((await h.call('sales', 'issue_charge', { quote_id: a.quoteId })).ok).toBe(true);
  });

  it('two orders apply the same code concurrently: exactly one wins (conditional UPDATE)', async () => {
    await newCode('TEST1');
    const a = await readyQuote(uniqueHandle('a'));
    const b = await readyQuote(uniqueHandle('b'));
    const [ra, rb] = await Promise.all([
      h.call('sales', 'apply_discount_code', { quote_id: a.quoteId, code: 'TEST1' }),
      h.call('sales', 'apply_discount_code', { quote_id: b.quoteId, code: 'TEST1' }),
    ]);
    expect([ra.ok, rb.ok].filter(Boolean)).toHaveLength(1);
    const winner = ra.ok ? a : b;
    const loser = ra.ok ? rb : ra;
    expect(loser.error.code).toBe('discount_code_used');
    const code = (await h.repos.discountCodes.getByCode('TEST1'))!;
    expect(code).toMatchObject({ status: 'reserved', reservedOrderId: winner.orderId });
    const loserQuote = await h.repos.quotes.get((ra.ok ? b : a).quoteId);
    expect(loserQuote).toMatchObject({ amountMinor: LIST_3_ANNUAL, discountCodeId: null });

    // Winner: QR at the fixed price → verified payment → used by that order; the ledger records the real revenue.
    const qr = await h.call('sales', 'issue_charge', { quote_id: winner.quoteId });
    expect(qr.data.charge.amount_minor).toBe(FIXED);
    await payQuote(h, winner.quoteId);
    expect(await h.repos.discountCodes.getByCode('TEST1')).toMatchObject({
      status: 'used',
      usedOrderId: winner.orderId,
    });
    const payments = (await h.repos.ledgerReader.listPaymentsForOrder(winner.orderId)).map(
      (e) => e.amountMinor,
    );
    expect(payments).toEqual([FIXED]);
    expect((await h.repos.discountCodes.listEvents(code.id)).map((e) => e.kind).sort()).toEqual(
      ['created', 'reserved', 'rejected', 'used'].sort(),
    );
    // A discount on a quote needs both columns.
    await expect(
      pool.query('UPDATE quotes SET original_amount_minor = NULL WHERE id = $1', [winner.quoteId]),
    ).rejects.toThrow();
  });

  it('repository contract: reserve/release/markUsed/disable are conditional', async () => {
    const c = await newCode('FAKE2');
    const a = await readyQuote(uniqueHandle('c'));
    const b = await readyQuote(uniqueHandle('d'));
    const repo = h.repos.discountCodes;
    const now = clock.now();
    const [x, y] = await Promise.all([
      repo.reserve(c.id, a.orderId, a.quoteId, now),
      repo.reserve(c.id, b.orderId, b.quoteId, now),
    ]);
    expect([x, y].filter(Boolean)).toHaveLength(1);
    const holder = x ? a : b;
    const other = x ? b : a;
    expect(await repo.release(c.id, other.orderId, now)).toBe(false);
    expect((await repo.getReservedForOrder(holder.orderId))?.id).toBe(c.id);
    expect(await repo.disable(c.id, now, false)).toBe(false);
    expect(await repo.markUsed(c.id, other.orderId, now)).toBe(false);
    expect(await repo.release(c.id, holder.orderId, now)).toBe(true);
    // Released → re-claimable by a verified payment (active → used).
    expect(await repo.markUsed(c.id, other.orderId, now)).toBe(true);
    expect(await repo.disable(c.id, now, true)).toBe(false);
    expect(await repo.list({ status: 'used', limit: 10 })).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: c.id, usedOrderId: other.orderId })]),
    );
    await repo.appendEvent({
      id: `dce_it_${randomBytes(4).toString('hex')}`,
      codeId: null,
      kind: 'rejected',
      orderId: a.orderId,
      leadId: a.leadId,
      conversationKeyHash: 'f'.repeat(64),
      reason: 'unknown',
      actor: 'it',
      at: now,
    });
    expect(await repo.countRejectedSince({ orderId: a.orderId }, new Date(0))).toBe(1);
    expect(await repo.countRejectedSince({ conversationKeyHash: 'f'.repeat(64) }, new Date(0))).toBe(1);
    expect(await repo.countRejectedSince({ leadId: a.leadId }, new Date(now.getTime() + 1))).toBe(0);
  });

  it('the quote row lock: a charge insert waits for an apply in progress and then charges the repriced amount', async () => {
    const c = await newCode('LOCK1');
    const a = await readyQuote(uniqueHandle('e'));
    // The customer first said «no» (decline_discount_code), so the gate passes on the committed (list) quote.
    expect((await h.call('sales', 'decline_discount_code', { quote_id: a.quoteId })).ok).toBe(true);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const txRepos = createPgRepos(client, { pool, inTx: true });
      expect(await txRepos.discountCodes.reserve(c.id, a.orderId, a.quoteId, clock.now())).not.toBeNull();
      expect(await txRepos.quotes.applyDiscount(a.quoteId, c.id, FIXED, LIST_3_ANNUAL)).toBe(true);
      // issue_charge reads the committed (list) amount, then its charge INSERT blocks on the quote row lock.
      const pending = h.call('sales', 'issue_charge', { quote_id: a.quoteId });
      await new Promise((r) => setTimeout(r, 300));
      await client.query('COMMIT');
      const r = await pending;
      expect(r.ok).toBe(true);
      expect(r.data.charge.amount_minor).toBe(FIXED);
      expect((await h.repos.charges.getByQuote(a.quoteId))?.amountMinor).toBe(FIXED);
    } finally {
      client.release();
    }
    // Once the charge exists, the quote can no longer be changed by a code.
    expect(await h.repos.quotes.removeDiscount(a.quoteId, c.id)).toBe(false);
  });

  it('expiry: the sweep releases a lapsed reservation and restores the quote; the code is usable again', async () => {
    const c = await newCode('SWEEP1');
    const a = await readyQuote(uniqueHandle('f'));
    expect((await h.call('sales', 'apply_discount_code', { quote_id: a.quoteId, code: 'sweep1' })).ok).toBe(
      true,
    );
    clock.advanceHours(25);
    const r = await h.services.discountCodes.sweep();
    expect(r.released).toBeGreaterThanOrEqual(1);
    expect((await h.repos.discountCodes.get(c.id))?.status).toBe('active');
    expect((await h.repos.quotes.get(a.quoteId))?.amountMinor).toBe(LIST_3_ANNUAL);
    const b = await readyQuote(uniqueHandle('g'));
    expect((await h.call('sales', 'apply_discount_code', { quote_id: b.quoteId, code: 'SWEEP1' })).ok).toBe(
      true,
    );
  });
});
