import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool, migrate, MIGRATIONS_DIR } from '../../src/adapters/postgres/db.js';
import { createPgRepos, pgTx } from '../../src/adapters/postgres/repos.js';
import { ManualClock } from '../../src/domain/clock.js';
import {
  cancelSubscriptionsOfLead,
  confirmContact,
  createHarness,
  type Harness,
  kaiaWebhook,
  paidData,
  payQuote,
  quoteAndCharge,
  settleDiscountStep,
  verifyLeadContact,
} from '../helpers/harness.js';

/**
 * Migration 011 (`order_contacts` + find_my_order lookup indexes) on Postgres: the contact row (upsert, CHECKs),
 * erasure and retention, the domain lookup window and the QR-link key (page vs image form), and the whole
 * contact → QR → payment → find_my_order path. Runs only with DATABASE_URL; fresh schema, dropped afterwards.
 * Fixture data only (example domains, fictitious e-mails and phones).
 */
const DATABASE_URL = process.env.DATABASE_URL;

describe.skipIf(!DATABASE_URL)('order contacts and order lookup on Postgres (integration)', () => {
  const schema = `it_oct_${randomBytes(5).toString('hex')}`;
  let admin: pg.Pool;
  let pool: pg.Pool;
  let h: Harness;
  const clock = new ManualClock('2026-12-11T14:00:00.000Z');

  beforeAll(async () => {
    admin = createPool({ connectionString: DATABASE_URL as string, max: 2 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = createPool({ connectionString: DATABASE_URL as string, searchPath: schema, max: 8 });
    await migrate(pool);
    h = await createHarness({ repos: createPgRepos(pool, { pool, inTx: false }), tx: pgTx(pool), clock });
    // Own example domains (static DNS of the harness).
    for (const d of [
      'order-lookup-pg.example',
      'order-ref-pg.example',
      'order-code-pg.example',
      'order-extra-pg.example',
    ])
      h.dns.set(d, { ns: ['ns1.example.test'], mx: ['mx.mailhost.test'] });
  });

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin?.end();
  });

  it('011 is re-runnable; the database enforces the phone shape and phone/source pairing', async () => {
    await pool.query(await readFile(join(MIGRATIONS_DIR, '011_order_contacts.sql'), 'utf8'));
    const { orderId } = await quoteAndCharge(h, {
      lead: { channel: 'email', handle: 'pg.contacto1@example.com' },
      contact: null,
    });
    const at = clock.now();
    await expect(
      pool.query(
        `INSERT INTO order_contacts (order_id, email, phone, phone_source, confirmed_at, created_at, updated_at)
         VALUES ($1, NULL, '70000000', 'customer', $2, $2, $2)`,
        [orderId, at],
      ),
    ).rejects.toThrow(/order_contacts_phone_check/);
    await expect(
      pool.query(
        `INSERT INTO order_contacts (order_id, email, phone, phone_source, confirmed_at, created_at, updated_at)
         VALUES ($1, NULL, '+59170000000', NULL, $2, $2, $2)`,
        [orderId, at],
      ),
    ).rejects.toThrow(/order_contacts_check/);
    const idx = await pool.query(
      `SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND indexname = ANY($2::text[]) ORDER BY indexname`,
      [schema, ['charges_qr_image_key_idx', 'charges_qr_page_key_idx', 'orders_domain_recent_idx']],
    );
    expect(idx.rows.map((r) => r.indexname)).toEqual([
      'charges_qr_image_key_idx',
      'charges_qr_page_key_idx',
      'orders_domain_recent_idx',
    ]);
  });

  it('upsert keeps created_at, get maps every column; retention deletes by updated_at', async () => {
    const { orderId } = await quoteAndCharge(h, {
      lead: { channel: 'email', handle: 'pg.contacto2@example.com' },
      contact: null,
    });
    const t0 = clock.now();
    await h.repos.orderContacts.upsert({
      orderId,
      email: 'pg.contacto2@example.com',
      phone: null,
      phoneSource: null,
      confirmedAt: t0,
      emailVerifiedAt: t0,
      phoneVerifiedAt: null,
      createdAt: t0,
      updatedAt: t0,
    });
    const t1 = new Date(t0.getTime() + 60_000);
    await h.repos.orderContacts.upsert({
      orderId,
      email: 'pg.contacto2@example.com',
      phone: '+59170000000',
      phoneSource: 'customer',
      confirmedAt: t1,
      emailVerifiedAt: t0,
      phoneVerifiedAt: t1,
      createdAt: t1,
      updatedAt: t1,
    });
    expect(await h.repos.orderContacts.get(orderId)).toEqual({
      orderId,
      email: 'pg.contacto2@example.com',
      phone: '+59170000000',
      phoneSource: 'customer',
      confirmedAt: t1,
      emailVerifiedAt: t0,
      phoneVerifiedAt: t1,
      createdAt: t0,
      updatedAt: t1,
    });
    expect(await h.repos.orderContacts.deleteUpdatedBefore(t1)).toBe(0);
    expect(
      await h.repos.orderContacts.deleteUpdatedBefore(new Date(t1.getTime() + 1)),
    ).toBeGreaterThanOrEqual(1);
    expect(await h.repos.orderContacts.get(orderId)).toBeNull();
  });

  it('findRecentByDomain: newest order of the domain inside the window, case-insensitive; erased orders never match', async () => {
    const domain = 'other-customer.test';
    const first = await quoteAndCharge(h, {
      lead: { channel: 'email', handle: 'pg.dominio1@example.com' },
      facts: { domain },
    });
    clock.advanceMs(60_000);
    const second = await quoteAndCharge(h, {
      lead: { channel: 'email', handle: 'pg.dominio2@example.com' },
      facts: { domain },
    });
    const since = new Date(clock.now().getTime() - 30 * 86_400_000);
    expect((await h.repos.orders.findRecentByDomain(domain, since))?.id).toBe(second.orderId);
    expect(await h.repos.orders.findRecentByDomain('nada.test', since)).toBeNull();
    // Outside the window: nothing.
    expect(await h.repos.orders.findRecentByDomain(domain, new Date(clock.now().getTime() + 1))).toBeNull();
    // Erasure redacts the facts: the order no longer matches, and its contact row is gone.
    expect(await h.repos.orderContacts.get(second.orderId)).not.toBeNull();
    await cancelSubscriptionsOfLead(h, second.leadId);
    await h.services.privacy.eraseSubject(second.leadId);
    expect(await h.repos.orderContacts.get(second.orderId)).toBeNull();
    expect((await h.repos.orders.findRecentByDomain(domain, since))?.id).toBe(first.orderId);
  });

  it('findByQrLink: page and image form of the same QR match exactly; anything else does not', async () => {
    const { charge, orderId } = await quoteAndCharge(h, {
      lead: { channel: 'email', handle: 'pg.qr@example.com' },
    });
    const page = charge.data.charge.qr_page_url as string;
    const image = charge.data.charge.qr_image_url as string;
    expect((await h.repos.charges.findByQrLink(page))?.orderId).toBe(orderId);
    expect((await h.repos.charges.findByQrLink(image.replace(/\.png$/, '')))?.orderId).toBe(orderId);
    expect(await h.repos.charges.findByQrLink(`${page}x`)).toBeNull();
    expect(await h.repos.charges.findByQrLink(page.toUpperCase())).toBeNull();
    // The '.' of '\.png$' is literal: a link ending in 'Xpng' keeps it.
    const stored = (await h.repos.charges.findByQrLink(page))!;
    await h.repos.charges.update(stored.id, {
      qr: {
        payload: null,
        imagePngBase64: null,
        imageUrl: null,
        pageUrl: 'https://example.invalid/qr/abcXpng',
      },
    });
    expect(await h.repos.charges.findByQrLink('https://example.invalid/qr/abc')).toBeNull();
    expect((await h.repos.charges.findByQrLink('https://example.invalid/qr/abcXpng'))?.id).toBe(stored.id);
  });

  it('end to end on Postgres: contact → QR → payment → find_my_order (QR link, then domain + contact e-mail)', async () => {
    const lead = await h.call('web_attention', 'upsert_lead', { channel: 'web_chat' });
    await verifyLeadContact(h, lead.data.lead_id, 'web_attention');
    const q = await h.call('web_attention', 'create_quote', {
      lead_id: lead.data.lead_id,
      product_type: 'workspace',
      sku: 'ws-starter',
      quantity: 1,
      term_months: 12,
      facts: { domain: 'order-lookup-pg.example' },
    });
    const orderId = q.data.order_id as string;
    const quoteId = q.data.quote.quote_id as string;
    await h.call('web_attention', 'accept_quote_terms', {
      order_id: orderId,
      quote_id: quoteId,
      accepted_policies: q.data.quote.policies_to_disclose,
    });
    expect((await h.call('web_attention', 'issue_charge', { quote_id: quoteId })).error.code).toBe(
      'datos_contacto_faltantes',
    );
    // E-mail only: a typed mobile needs a WhatsApp authentication code, not configured in this harness (unit-tested).
    await confirmContact(h, orderId, { contact_email: 'pg.final@example.com' }, 'web_attention');
    await settleDiscountStep(h, quoteId, 'web_attention');
    const issued = await h.call('web_attention', 'issue_charge', { quote_id: quoteId });
    expect(issued.ok).toBe(true);
    await payQuote(h, quoteId);
    const find = (args: Record<string, unknown>, cid: string) =>
      h.executor.execute(h.as('web_attention'), 'find_my_order', args, `${cid}-1`, cid) as Promise<{
        ok: boolean;
        data?: any;
      }>;
    const byQr = await find({ qr_link: issued.data.charge.qr_image_url }, 'conv_pg_find_000001');
    expect(byQr.data).toMatchObject({ found: true, domain: 'order-lookup-pg.example' });
    expect(['paid', 'activating', 'active']).toContain(byQr.data.status);
    expect((await find({ domain: 'order-lookup-pg.example' }, 'conv_pg_find_000002')).data.status).toBe(
      'need_contact_email',
    );
    const ok = await find(
      { domain: 'Order-Lookup-PG.example', contact_email: 'PG.final@example.com' },
      'conv_pg_find_000003',
    );
    expect(ok.data.found).toBe(true);
    expect(JSON.stringify(ok)).not.toMatch(/pg\.final|\+591|ord_|quo_/);
  });

  it('011 additions: order-reference and contact-e-mail lookups, contact source, lookup-code rows', async () => {
    const idx = await pool.query(
      `SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND indexname = ANY($2::text[]) ORDER BY indexname`,
      [
        schema,
        [
          'ledger_extra_payment_once_uidx',
          'order_contacts_email_idx',
          'order_lookup_codes_conv_idx',
          'order_lookup_codes_expires_idx',
          'orders_ref_idx',
        ],
      ],
    );
    expect(idx.rows).toHaveLength(5);
    const { orderId, leadId } = await quoteAndCharge(h, {
      lead: { channel: 'email', handle: 'pg.ref@example.com' },
      facts: { domain: 'order-ref-pg.example' },
      contact: { contact_email: 'pg.ref.contacto@example.com' },
    });
    const since = new Date(clock.now().getTime() - 86_400_000);
    const ref = orderId.slice(-12);
    expect(ref).toMatch(/^[0-9a-f-]{12}$/);
    expect((await h.repos.orders.findRecentByRef(ref, since))?.id).toBe(orderId);
    expect(await h.repos.orders.findRecentByRef(ref, new Date(clock.now().getTime() + 1))).toBeNull();
    expect(await h.repos.orderContacts.findRecentOrderIdByEmail('pg.ref.contacto@example.com', since)).toBe(
      orderId,
    );
    expect(await h.repos.orderContacts.findRecentOrderIdByEmail('nadie@example.com', since)).toBeNull();

    // Customer contact origin (seeded after payment with source order_contact).
    await payQuote(h, (await h.repos.orders.get(orderId))!.currentQuoteId!);
    const customer = (await h.repos.customers.getByLead(leadId))!;
    const contacts = await h.repos.contacts.listForCustomer(customer.id);
    expect(contacts.find((c) => c.value === 'pg.ref.contacto@example.com')?.source).toBe('order_contact');
    await expect(
      pool.query(`UPDATE customer_contacts SET source = 'otro' WHERE customer_id = $1`, [customer.id]),
    ).rejects.toThrow(/customer_contacts_source_check/);

    // Lookup-code rows: open list, attempts, single consumption, expiry purge, erasure.
    const now = clock.now();
    const row = (id: string, conv: string, expiresInMs: number) => ({
      id,
      orderId,
      conversationKeyHash: conv.padEnd(64, '0'),
      codeHash: 'c'.repeat(64),
      expiresAt: new Date(now.getTime() + expiresInMs),
      attempts: 0,
      consumedAt: null,
      createdAt: now,
    });
    await h.repos.orderLookupCodes.insert(row(`olc_${randomBytes(4).toString('hex')}`, 'a', 600_000));
    await h.repos.orderLookupCodes.insert(row(`olc_${randomBytes(4).toString('hex')}`, 'a', -1));
    const open = await h.repos.orderLookupCodes.listOpenForConversation('a'.padEnd(64, '0'), now, 5);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ orderId, attempts: 0, consumedAt: null });
    for (let i = 0; i < 5; i++) await h.repos.orderLookupCodes.incrementAttempts([open[0]!.id]);
    expect(await h.repos.orderLookupCodes.listOpenForConversation('a'.padEnd(64, '0'), now, 5)).toEqual([]);
    expect(await h.repos.orderLookupCodes.consume(open[0]!.id, now)).toBe(true);
    expect(await h.repos.orderLookupCodes.consume(open[0]!.id, now)).toBe(false);
    expect(await h.repos.orderLookupCodes.deleteExpiredBefore(now)).toBe(1);
    await h.repos.orderLookupCodes.deleteForOrders([orderId]);
    const left = await pool.query('SELECT count(*)::int AS n FROM order_lookup_codes WHERE order_id = $1', [
      orderId,
    ]);
    expect(left.rows[0].n).toBe(0);
  });

  it('find_my_order by order reference + domain and by one-time code, on Postgres', async () => {
    const { orderId } = await quoteAndCharge(h, {
      lead: { channel: 'email', handle: 'pg.code@example.com' },
      facts: { domain: 'order-code-pg.example' },
      contact: { contact_email: 'pg.code.contacto@example.com' },
    });
    const call = (tool: string, args: Record<string, unknown>, cid: string) =>
      h.executor.execute(h.as('web_attention'), tool, args, `${cid}-1`, cid) as Promise<{
        ok: boolean;
        data?: any;
      }>;
    const byRef = await call(
      'find_my_order',
      { order_ref: orderId.slice(-12), domain: 'order-code-pg.example' },
      'conv_pg_ref_0000001',
    );
    expect(byRef.data).toMatchObject({
      found: true,
      status: 'pending_payment',
      domain: 'order-code-pg.example',
    });
    const sent = await call(
      'send_order_lookup_code',
      { contact_email: 'PG.Code.Contacto@example.com' },
      'conv_pg_code_000001',
    );
    expect(sent.data.status).toBe('sent_if_found');
    await h.services.orderLookup.flush();
    const mail = h.email.sent.filter((m) => m.tag === 'order_lookup_code').at(-1)!;
    expect(mail.to).toBe('pg.code.contacto@example.com');
    const code = /es (\d{6})\./.exec(mail.text)![1]!;
    expect((await call('find_my_order', { lookup_code: code }, 'conv_pg_code_000002')).data.status).toBe(
      'code_invalid',
    );
    expect((await call('find_my_order', { lookup_code: code }, 'conv_pg_code_000001')).data).toMatchObject({
      found: true,
      status: 'pending_payment',
    });
  });

  it('extra payment on Postgres: recorded once (unique per payment reference), one refund case, one e-mail', async () => {
    const { orderId, quoteId } = await quoteAndCharge(h, {
      lead: { channel: 'email', handle: 'pg.extra@example.com' },
      facts: { domain: 'order-extra-pg.example' },
      contact: { contact_email: 'pg.extra.contacto@example.com' },
    });
    const deliver = async (eventId: string, ptx: string) => {
      await h.services.paymentEvents.ingest(
        kaiaWebhook({
          eventId,
          type: 'charge.paid',
          data: await paidData(h, quoteId, { payer: { providerTxId: ptx, maskedName: 'J*** P***' } }),
          at: clock.now(),
        }),
      );
      await h.services.paymentEvents.processPending();
    };
    const suffix = randomBytes(4).toString('hex');
    await deliver(`evt_pg_extra_1_${suffix}`, `ptx_pg_1_${suffix}`);
    await deliver(`evt_pg_extra_2_${suffix}`, `ptx_pg_2_${suffix}`);
    await deliver(`evt_pg_extra_3_${suffix}`, `ptx_pg_2_${suffix}`);
    const kinds = await pool.query('SELECT kind FROM ledger_entries WHERE order_id = $1 ORDER BY seq', [
      orderId,
    ]);
    expect(kinds.rows.map((r) => r.kind)).toEqual(['payment_received', 'extra_payment_received']);
    const cases = await pool.query(`SELECT category FROM cases WHERE order_id = $1`, [orderId]);
    expect(cases.rows).toEqual([{ category: 'refund_request' }]);
    expect(
      h.email.sent.filter(
        (m) => m.tag === 'extra_payment_refund' && m.to === 'pg.extra.contacto@example.com',
      ),
    ).toHaveLength(1);
    // The database refuses a second row for the same (provider, charge, payment reference).
    const extra = await pool.query(
      `SELECT refs FROM ledger_entries WHERE order_id = $1 AND kind = 'extra_payment_received'`,
      [orderId],
    );
    expect(extra.rows[0].refs).toMatchObject({ refundDue: true, extraReason: 'second_payment_same_charge' });
  });
});
