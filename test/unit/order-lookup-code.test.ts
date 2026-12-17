import { describe, expect, it } from 'vitest';
import { uuidIds } from '../../src/domain/clock.js';
import type { OrderLookupCode } from '../../src/domain/order-lookup-code.js';
import {
  confirmContact,
  createHarness,
  type Harness,
  verifyLeadContact,
  settleDiscountStep,
} from '../helpers/harness.js';

/**
 * send_order_lookup_code + find_my_order(lookup_code): a customer in a new chat who only remembers the contact
 * e-mail. Non-oracle answers, HMACs only, bound to the conversation and the order, 10 minutes, 5 attempts, rate
 * limits per e-mail and per conversation. Fixture data only.
 */

const CONTACT = 'compra.reciente@example.com';
const SENT =
  'Si hay una compra con ese correo, te acabo de enviar un código de 6 dígitos. ¿Me lo dictas cuando te llegue?';
const INVALID = 'Ese código no es válido o ya venció. ¿Quieres que te envíe otro?';

type Result = { ok: boolean; data?: any; error?: any };
const chat = (h: Harness, cid: string | null) => (tool: string, args: unknown) =>
  h.executor.execute(h.as('web_attention'), tool, args, `${cid}-r`, cid) as Promise<Result>;

async function purchase(h: Harness) {
  const lead = await h.call('web_attention', 'upsert_lead', { channel: 'web_chat' });
  await verifyLeadContact(h, lead.data.lead_id, 'web_attention');
  const q = await h.call('web_attention', 'create_quote', {
    lead_id: lead.data.lead_id,
    product_type: 'workspace',
    sku: 'ws-starter',
    quantity: 1,
    term_months: 12,
    facts: { domain: 'example-customer.test' },
  });
  await h.call('web_attention', 'accept_quote_terms', {
    order_id: q.data.order_id,
    quote_id: q.data.quote.quote_id,
    accepted_policies: q.data.quote.policies_to_disclose,
  });
  await confirmContact(h, q.data.order_id, { contact_email: CONTACT }, 'web_attention');
  await settleDiscountStep(h, q.data.quote.quote_id, 'web_attention');
  expect((await h.call('web_attention', 'issue_charge', { quote_id: q.data.quote.quote_id })).ok).toBe(true);
  return { leadId: lead.data.lead_id as string, orderId: q.data.order_id as string };
}

const codeMails = (h: Harness) => h.email.sent.filter((m) => m.tag === 'order_lookup_code');
const lastCode = (h: Harness) => /es (\d{6})\./.exec(codeMails(h).at(-1)?.text ?? '')?.[1] ?? '';
const rows = (h: Harness) =>
  (h.memory!.snapshot() as { orderLookupCodes: OrderLookupCode[] }).orderLookupCodes;

async function request(h: Harness, cid: string | null, email = CONTACT) {
  const r = await chat(h, cid)('send_order_lookup_code', { contact_email: email });
  await h.services.orderLookup.flush();
  return r;
}

describe('one-time code to the contact e-mail', () => {
  it('answers identically for a known and an unknown e-mail (no oracle); only the known one gets a code', async () => {
    const h = await createHarness({ ids: uuidIds });
    await purchase(h);
    const known = await request(h, 'conv_code_known_00001');
    const unknown = await request(h, 'conv_code_unknown_0001', 'nadie@example.com');
    const malformed = await request(h, 'conv_code_malform_0001', 'no-es-un-correo');
    expect(known).toEqual(unknown);
    expect(malformed).toEqual(unknown);
    expect(known.data).toMatchObject({ status: 'sent_if_found', customer_message: SENT });
    expect(codeMails(h).map((m) => m.to)).toEqual([CONTACT]);
    // Same log line for every request; never the e-mail or the code.
    const lines = h.logLines.filter((l) => l.includes('order lookup code'));
    expect(lines).toHaveLength(3);
    expect(new Set(lines.map((l) => JSON.parse(l).outcome))).toEqual(new Set(['requested']));
    for (const l of h.logLines) {
      expect(l).not.toContain(CONTACT);
      expect(l).not.toContain('nadie@example.com');
      expect(l).not.toContain(lastCode(h));
    }
    // Stored: HMACs only, bound to the order and the conversation.
    expect(rows(h)).toHaveLength(1);
    const stored = JSON.stringify(rows(h));
    expect(stored).not.toContain(lastCode(h));
    expect(stored).not.toContain(CONTACT);
    expect(stored).not.toContain('conv_code_known_00001');
    expect(rows(h)[0]).toMatchObject({ attempts: 0, consumedAt: null });
  });

  it('the code works once, only in the conversation that asked for it, for 10 minutes', async () => {
    const h = await createHarness({ ids: uuidIds });
    await purchase(h);
    await request(h, 'conv_code_owner_000001');
    const code = lastCode(h);
    // Another conversation (e.g. someone who saw the code) cannot use it.
    const other = await chat(h, 'conv_code_other_000001')('find_my_order', { lookup_code: code });
    expect(other.data).toMatchObject({ found: false, status: 'code_invalid', customer_message: INVALID });
    expect(JSON.stringify(other)).not.toMatch(/example-customer|ord_/);
    const ok = await chat(h, 'conv_code_owner_000001')('find_my_order', { lookup_code: code });
    expect(ok.data).toMatchObject({
      found: true,
      status: 'pending_payment',
      domain: 'example-customer.test',
    });
    expect(
      (await chat(h, 'conv_code_owner_000001')('find_my_order', { lookup_code: code })).data.status,
    ).toBe('code_invalid');
    // Expiry.
    h.clock.advanceMs(2 * 60_000 + 1);
    await request(h, 'conv_code_owner_000001');
    const second = lastCode(h);
    h.clock.advanceMs(10 * 60_000);
    expect(
      (await chat(h, 'conv_code_owner_000001')('find_my_order', { lookup_code: second })).data,
    ).toMatchObject({ status: 'code_invalid', customer_message: INVALID });
  });

  it('5 wrong attempts kill the code (even the right one is refused afterwards)', async () => {
    const h = await createHarness({ ids: uuidIds });
    await purchase(h);
    await request(h, 'conv_code_attempts_001');
    const code = lastCode(h);
    const wrong = code === '000000' ? '111111' : '000000';
    // Through the service, with separate rate-limit keys, to reach the attempts cap itself.
    const find = (c: string, i: number) =>
      h.services.orderLookup.find({
        domain: null,
        contactEmail: null,
        qrLink: null,
        lookupCode: c,
        conversationId: 'conv_code_attempts_001',
        conversationKey: `attempt-${i}`,
      });
    for (let i = 0; i < 5; i++) expect((await find(wrong, i)).status).toBe('code_invalid');
    expect(rows(h)[0]!.attempts).toBe(5);
    expect((await find(code, 9)).status).toBe('code_invalid');
  });

  it('rate limits (fake clock): 1 per 2 minutes and 3 per hour per e-mail; 3 per hour per conversation', async () => {
    const h = await createHarness({ ids: uuidIds });
    await purchase(h);
    expect((await request(h, 'conv_rl_a_000000001')).data.status).toBe('sent_if_found');
    const tooSoon = await request(h, 'conv_rl_b_000000001');
    expect(tooSoon.data.status).toBe('rate_limited');
    expect(tooSoon.data.customer_message).not.toMatch(/no hay|no existe|no encontr/i);
    h.clock.advanceMs(2 * 60_000 + 1);
    expect((await request(h, 'conv_rl_c_000000001')).data.status).toBe('sent_if_found');
    h.clock.advanceMs(2 * 60_000 + 1);
    expect((await request(h, 'conv_rl_d_000000001')).data.status).toBe('sent_if_found');
    h.clock.advanceMs(2 * 60_000 + 1);
    expect((await request(h, 'conv_rl_e_000000001')).data.status).toBe('rate_limited'); // 4th in the hour
    expect(codeMails(h)).toHaveLength(3);
    // The same limits for an unknown e-mail (counted per request, not per purchase: no oracle).
    expect((await request(h, 'conv_rl_f_000000001', 'nadie@example.com')).data.status).toBe('sent_if_found');
    expect((await request(h, 'conv_rl_g_000000001', 'nadie@example.com')).data.status).toBe('rate_limited');

    // Per conversation: 3 per hour, whatever the e-mails.
    h.clock.advanceMs(3_600_000);
    for (const e of ['a@example.com', 'b@example.com', 'c@example.com'])
      expect((await request(h, 'conv_rl_same_0000001', e)).data.status).toBe('sent_if_found');
    expect((await request(h, 'conv_rl_same_0000001', 'd@example.com')).data.status).toBe('rate_limited');
  });

  it('unavailable without a conversation id or without a key (fail closed); nothing is sent', async () => {
    const h = await createHarness({ ids: uuidIds });
    await purchase(h);
    const noConv = await request(h, null);
    expect(noConv.data).toMatchObject({
      status: 'unavailable',
      customer_message: 'Ahora no puedo enviarte un código por correo. ¿Me das el dominio que compraste?',
    });
    // The purchase needs the pepper (its contact e-mail is verified by a code); the key is removed afterwards.
    const off = await createHarness({ ids: uuidIds });
    await purchase(off);
    off.services.ctx.accounts!.pepper = null;
    expect((await request(off, 'conv_nokey_000000001')).data.status).toBe('unavailable');
    expect(codeMails(h)).toEqual([]);
    expect(codeMails(off)).toEqual([]);
    // An explicit ORDER_LOOKUP_CODE_KEY works without the account pepper.
    const own = await createHarness({ ids: uuidIds });
    (own.services.ctx as { orderLookupCodeKey?: string }).orderLookupCodeKey =
      'fixture-order-lookup-key-not-a-real-secret-00';
    await purchase(own);
    own.services.ctx.accounts!.pepper = null;
    expect((await request(own, 'conv_ownkey_00000001')).data.status).toBe('sent_if_found');
    expect(codeMails(own)).toHaveLength(1);
  });

  it('privacy: the purge deletes expired codes; erasing the lead deletes its codes', async () => {
    const h = await createHarness({ ids: uuidIds });
    const p = await purchase(h);
    await request(h, 'conv_purge_000000001');
    h.clock.advanceMs(10 * 60_000 + 1);
    const r = await h.services.privacy.purge({ dryRun: false });
    expect(r.accounts).toMatchObject({ orderLookupCodesDeleted: 1 });
    expect(rows(h)).toEqual([]);
    h.clock.advanceMs(2 * 60_000);
    await request(h, 'conv_purge_000000002');
    expect(rows(h)).toHaveLength(1);
    await h.services.privacy.eraseSubject(p.leadId, 'board:test');
    expect(rows(h)).toEqual([]);
  });
});
