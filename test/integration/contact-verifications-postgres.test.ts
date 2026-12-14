import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool, migrate, MIGRATIONS_DIR } from '../../src/adapters/postgres/db.js';
import { createPgRepos, pgTx } from '../../src/adapters/postgres/repos.js';
import { ManualClock } from '../../src/domain/clock.js';
import type { ContactVerification } from '../../src/domain/contact-verification.js';
import {
  cancelSubscriptionsOfLead,
  createHarness,
  type Harness,
  lastContactCode,
  payQuote,
  quoteAndCharge,
} from '../helpers/harness.js';

/**
 * Migration 014 (`contact_verifications` + `order_contacts.email_verified_at` / `phone_verified_at`) on Postgres:
 * the repository contract (one open code per lead/conversation/channel, atomic attempts, single use, live proofs,
 * counts for the send limits and the daily brake, erasure and purge) and the whole verify → quote → QR → payment
 * path with the verified contact seeded into the account. Runs only with DATABASE_URL; fresh schema, dropped
 * afterwards. Fixture data only (HMAC-shaped placeholders, example domains and e-mails).
 */
const DATABASE_URL = process.env.DATABASE_URL;
const hex = (c: string) => c.repeat(64);

describe.skipIf(!DATABASE_URL)('contact verification on Postgres (integration)', () => {
  const schema = `it_cvc_${randomBytes(5).toString('hex')}`;
  let admin: pg.Pool;
  let pool: pg.Pool;
  let h: Harness;
  const clock = new ManualClock('2026-12-14T14:00:00.000Z');

  beforeAll(async () => {
    admin = createPool({ connectionString: DATABASE_URL as string, max: 2 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = createPool({ connectionString: DATABASE_URL as string, searchPath: schema, max: 8 });
    await migrate(pool);
    h = await createHarness({ repos: createPgRepos(pool, { pool, inTx: false }), tx: pgTx(pool), clock });
  });

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin?.end();
  });

  const row = (o: Partial<ContactVerification> & { id: string; leadId: string }): ContactVerification => ({
    conversationKeyHash: hex('a'),
    channel: 'email',
    valueHash: hex('b'),
    codeHash: hex('c'),
    createdAt: clock.now(),
    expiresAt: new Date(clock.now().getTime() + 10 * 60_000),
    attempts: 0,
    maxAttempts: 5,
    verifiedAt: null,
    verifiedUntil: null,
    invalidatedAt: null,
    ...o,
  });

  it('014 is re-runnable; one open code per lead, conversation and channel; checks hold', async () => {
    await pool.query(await readFile(join(MIGRATIONS_DIR, '014_contact_verifications.sql'), 'utf8'));
    const lead = await h.call('sales', 'upsert_lead', { channel: 'web_chat' });
    const leadId = lead.data.lead_id as string;
    const repo = h.repos.contactVerifications;
    await repo.insert(row({ id: `cvc_${randomBytes(6).toString('hex')}`, leadId }));
    await expect(
      repo.insert(row({ id: `cvc_${randomBytes(6).toString('hex')}`, leadId })),
    ).rejects.toMatchObject({
      code: 'conflict',
    });
    // Another channel or conversation is independent.
    await repo.insert(row({ id: `cvc_${randomBytes(6).toString('hex')}`, leadId, channel: 'phone' }));
    await repo.insert(
      row({ id: `cvc_${randomBytes(6).toString('hex')}`, leadId, conversationKeyHash: hex('d') }),
    );
    await expect(
      pool.query(
        `INSERT INTO contact_verifications (id, lead_id, conversation_key_hash, channel, value_hash, code_hash,
           created_at, expires_at, attempts, max_attempts, verified_at, verified_until)
         VALUES ('cvc_bad', $1, $2, 'sms', $2, $2, now(), now(), 0, 5, NULL, NULL)`,
        [leadId, hex('e')],
      ),
    ).rejects.toThrow();
    // verified_at and verified_until go together.
    await expect(
      pool.query(
        `INSERT INTO contact_verifications (id, lead_id, conversation_key_hash, channel, value_hash, code_hash,
           created_at, expires_at, attempts, max_attempts, verified_at, verified_until, invalidated_at)
         VALUES ('cvc_bad2', $1, $2, 'email', $2, $2, now(), now(), 0, 5, now(), NULL, now())`,
        [leadId, hex('e')],
      ),
    ).rejects.toThrow();
  });

  it('attempts are counted atomically and capped; single use; live proofs; counts; purge and erasure', async () => {
    const lead = await h.call('sales', 'upsert_lead', { channel: 'web_chat' });
    const leadId = lead.data.lead_id as string;
    const repo = h.repos.contactVerifications;
    const conv = hex('1');
    const id = `cvc_${randomBytes(6).toString('hex')}`;
    await repo.insert(row({ id, leadId, conversationKeyHash: conv, valueHash: hex('2'), maxAttempts: 3 }));
    expect((await repo.latestPending(leadId, conv, null))?.id).toBe(id);
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => repo.registerAttempt(id, clock.now())));
    expect(results.filter(Boolean)).toHaveLength(3);
    expect(await repo.sumAttemptsForValueSince('email', hex('2'), new Date(0))).toBe(3);
    expect(await repo.registerAttempt(id, clock.now())).toBeNull();

    // A new code supersedes the open one; it verifies once.
    await repo.invalidateOpen(leadId, conv, 'email', clock.now());
    expect(await repo.latestPending(leadId, conv, 'email')).toBeNull();
    const id2 = `cvc_${randomBytes(6).toString('hex')}`;
    await repo.insert(row({ id: id2, leadId, conversationKeyHash: conv, valueHash: hex('2') }));
    expect(await repo.registerAttempt(id2, clock.now())).toMatchObject({ id: id2, attempts: 1 });
    const until = new Date(clock.now().getTime() + 24 * 3_600_000);
    const [a, b] = await Promise.all([
      repo.markVerified(id2, clock.now(), until),
      repo.markVerified(id2, clock.now(), until),
    ]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    expect((await repo.listVerified(leadId, conv, 'email', clock.now(), hex('2'))).map((r) => r.id)).toEqual([
      id2,
    ]);
    expect(await repo.listVerified(leadId, conv, 'email', clock.now(), hex('9'))).toEqual([]);
    expect(await repo.listVerified(leadId, hex('8'), 'email', clock.now())).toEqual([]);
    expect(await repo.countForValueSince('email', hex('2'), new Date(0))).toBe(2);
    expect(await repo.countForConversationSince(conv, new Date(0))).toBe(2);
    // The proof ends with verified_until.
    expect(await repo.listVerified(leadId, conv, 'email', until)).toEqual([]);

    // Purge: only rows whose code and proof both ended.
    expect(
      await repo.deleteExpiredBefore(new Date(clock.now().getTime() + 3_600_000)),
    ).toBeGreaterThanOrEqual(1);
    expect((await repo.listVerified(leadId, conv, 'email', clock.now())).map((r) => r.id)).toEqual([id2]);
    await repo.deleteForLead(leadId);
    expect(await repo.listVerified(leadId, conv, 'email', clock.now())).toEqual([]);
  });

  it('verify → quote → QR → payment: the order contact keeps its stamp and seeds a verified account contact', async () => {
    const email = `pg.verificado.${randomBytes(3).toString('hex')}@example.com`;
    const { orderId, quoteId, leadId, charge } = await quoteAndCharge(h, {
      lead: { channel: 'email', handle: email },
      billing: { invoice_requested: false },
    });
    expect(charge.ok).toBe(true);
    expect(lastContactCode(h, email)).toMatch(/^\d{6}$/);
    const contact = await h.repos.orderContacts.get(orderId);
    expect(contact?.email).toBe(email);
    expect(contact?.emailVerifiedAt).toBeInstanceOf(Date);
    expect(contact?.phoneVerifiedAt).toBeNull();
    await payQuote(h, quoteId);
    const customer = (await h.repos.customers.getByLead(leadId))!;
    const contacts = await h.repos.contacts.listForCustomer(customer.id);
    expect(contacts.find((c) => c.value === email)?.verifiedAt).not.toBeNull();
    // Erasure removes the lead's codes (they reference the lead row).
    const count = async () =>
      (await pool.query('SELECT count(*)::int AS n FROM contact_verifications WHERE lead_id = $1', [leadId]))
        .rows[0].n as number;
    expect(await count()).toBeGreaterThan(0);
    await cancelSubscriptionsOfLead(h, leadId);
    await h.services.privacy.eraseSubject(leadId, 'board:test');
    expect(await count()).toBe(0);
  });
});
