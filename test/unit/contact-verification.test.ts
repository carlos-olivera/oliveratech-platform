import { describe, expect, it } from 'vitest';
import { uuidIds } from '../../src/domain/clock.js';
import { CONTACT_REQUEST_WEB_EMAIL_ONLY_ES, type OrderContact } from '../../src/domain/order-contact.js';
import {
  EMAIL_CODE_SENT_ES,
  EMAIL_VERIFICATION_REQUEST_ES,
  type ContactVerification,
} from '../../src/domain/contact-verification.js';
import type { AgentRole } from '../../src/domain/model.js';
import { OTP_FAILURES_PER_EMAIL_DAY } from '../../src/application/customer-auth-service.js';
import { createHarness, type Harness, lastContactCode, lastPhoneCode, payQuote } from '../helpers/harness.js';
import { invoicePdf, jobOf, providerReply, TEST_BOB_PRICES } from '../helpers/invoicing.js';

/**
 * Contact verification (owner rule, 14 Dec 2026): «Un correo siempre se verifica por OTP. Un celular que se ingresa
 * desde la web se verifica por OTP. Solo el celular que se ingresa desde WhatsApp no se verifica.»
 * Incident it prevents: a customer mistypes the e-mail, pays the QR, cannot sign in to "Mi cuenta" (OTP by e-mail)
 * and the invoice and purchase data go to a stranger. Fixture data only.
 */

const DOMAIN = 'example-customer.test';
const EMAIL = 'cliente.verificado@example.com';
const TYPO = 'cliente.verificdo@example.com';
const OTHER = 'otra.direccion@example.com';
const IP = '203.0.113.7';

type Result = { ok: boolean; data?: any; error?: any };

/** One conversation of an agent (X-Correlation-Id = cid; null = the agent identity, as orchestrated agents). */
function conversation(h: Harness, cid: string | null, role: AgentRole = 'web_attention') {
  let n = 0;
  return (tool: string, args: unknown) =>
    h.executor.execute(h.as(role), tool, args, `${cid ?? 'agent'}-req-${++n}`, cid) as Promise<Result>;
}
type Chat = ReturnType<typeof conversation>;

const codeMails = (h: Harness, to: string) =>
  h.email.sent.filter((m) => m.tag === 'contact_verification' && m.to === to);
const rows = (h: Harness) =>
  (h.memory!.snapshot() as { contactVerifications: ContactVerification[] }).contactVerifications;

const quoteArgs = (leadId: string) => ({
  lead_id: leadId,
  product_type: 'workspace',
  sku: 'ws-starter',
  quantity: 2,
  term_months: 12,
  facts: { domain: DOMAIN },
});

async function newLead(chat: Chat, o: { channel?: string; handle?: string } = {}) {
  const lead = await chat('upsert_lead', {
    channel: o.channel ?? 'web_chat',
    ...(o.handle ? { handle: o.handle } : {}),
  });
  expect(lead.ok).toBe(true);
  return lead.data.lead_id as string;
}

async function verifyEmail(h: Harness, chat: Chat, leadId: string, email = EMAIL) {
  const sent = await chat('send_contact_code', { lead_id: leadId, channel: 'email', email });
  expect(sent.data?.status).toBe('code_sent');
  const v = await chat('verify_contact_code', { lead_id: leadId, code: lastContactCode(h, email) });
  expect(v.data?.status).toBe('verified');
  return v;
}

/** Quote → terms → admin data → billing → contact: everything before issue_charge. */
async function readyToCharge(chat: Chat, leadId: string, billing: Record<string, unknown> = {}) {
  const q = await chat('create_quote', quoteArgs(leadId));
  expect(q.ok).toBe(true);
  const orderId = q.data.order_id as string;
  const quoteId = q.data.quote.quote_id as string;
  expect(
    (
      await chat('accept_quote_terms', {
        order_id: orderId,
        quote_id: quoteId,
        accepted_policies: q.data.quote.policies_to_disclose,
      })
    ).ok,
  ).toBe(true);
  const values = { domain: DOMAIN, adminEmail: `admin@${DOMAIN}` };
  expect(
    (await chat('confirm_provisioning_data', { order_id: orderId, values, read_back_values: values })).ok,
  ).toBe(true);
  const b = await chat('set_billing_details', {
    order_id: orderId,
    document_type: 'NIT',
    document_number: '1000000010',
    legal_name: 'Empresa Cliente Ficticia S.R.L.',
    ...billing,
  });
  expect(b.ok).toBe(true);
  return { orderId, quoteId };
}

describe('contact verification: end to end through payment, invoice and "Mi cuenta"', () => {
  it('code → verify → quote → QR → verified payment → invoice to that e-mail → portal sign-in with that e-mail', async () => {
    const h = await createHarness({
      invoicing: { emailDirectSend: true },
      prices: TEST_BOB_PRICES,
      ids: uuidIds,
    });
    const chat = conversation(h, 'conv_cv_e2e_0000001');
    const leadId = await newLead(chat);

    // No quote before the e-mail is verified: the agent is told what to ask, nothing is created.
    const early = await chat('create_quote', quoteArgs(leadId));
    expect(early.ok).toBe(false);
    expect(early.error.code).toBe('email_not_verified');
    expect(early.error.details.customer_message).toBe(EMAIL_VERIFICATION_REQUEST_ES);
    expect(early.error.details.next_step).toMatch(/send_contact_code/);
    expect(await h.repos.orders.listForLead(leadId)).toEqual([]);

    // The customer mistypes the e-mail: a code goes there, never arrives; the customer corrects it.
    const typo = await chat('send_contact_code', { lead_id: leadId, channel: 'email', email: TYPO });
    expect(typo.data).toMatchObject({
      status: 'code_sent',
      channel: 'email',
      email_masked: 'c***@example.com',
      expires_in_minutes: 10,
      customer_message: EMAIL_CODE_SENT_ES,
    });
    expect(typo.data.customer_message).toBe(
      'Te mandé un código de 6 dígitos a tu correo. Escríbelo aquí para confirmar que es tuyo. Si no te llegó, revisa ' +
        'spam o dime si el correo está mal y lo corregimos.',
    );
    const typoCode = lastContactCode(h, TYPO);
    const sent = await chat('send_contact_code', {
      lead_id: leadId,
      channel: 'email',
      email: ` ${EMAIL.toUpperCase()} `,
    });
    expect(sent.data.status).toBe('code_sent');
    const code = lastContactCode(h, EMAIL);
    // The LLM never sees a code or its hash: not in any tool result.
    for (const r of [typo, sent]) {
      expect(JSON.stringify(r)).not.toContain(code);
      expect(JSON.stringify(r)).not.toContain(typoCode);
      expect(JSON.stringify(r)).not.toMatch(/[0-9a-f]{64}/);
    }
    // The superseded code (typo address) no longer works.
    if (typoCode !== code) {
      const stale = await chat('verify_contact_code', { lead_id: leadId, code: typoCode });
      expect(stale.error.code).toBe('contact_code_invalid');
    }
    const ok = await chat('verify_contact_code', {
      lead_id: leadId,
      code: `${code.slice(0, 3)} ${code.slice(3)}`,
    });
    expect(ok.data).toMatchObject({ status: 'verified', channel: 'email' });
    expect(JSON.stringify(ok)).not.toContain(code);

    const { orderId, quoteId } = await readyToCharge(chat, leadId);
    // The contact step takes only the verified address (the typo is refused).
    const wrong = await chat('set_contact_details', {
      order_id: orderId,
      contact_email: TYPO,
      customer_confirmed: true,
    });
    expect(wrong.error.code).toBe('email_not_verified');
    const saved = await chat('set_contact_details', {
      order_id: orderId,
      contact_email: EMAIL,
      customer_confirmed: true,
    });
    expect(saved.data.contact).toMatchObject({ email_verified: true });
    expect((await chat('decline_discount_code', { quote_id: quoteId })).ok).toBe(true);
    const issued = await chat('issue_charge', { quote_id: quoteId });
    expect(issued.data.status).toBe('charge_issued');

    // Verified payment → invoice job → request to the provider → reply → invoice e-mailed to the VERIFIED address.
    await payQuote(h, quoteId);
    await h.services.invoicing.runOnce();
    const charge = (await h.repos.charges.getByQuote(quoteId))!;
    const job = (await h.repos.invoiceJobs.listForCharge(charge.id)).at(-1)!;
    expect(job).toBeDefined();
    expect(await h.services.messaging.invoiceRecipient(orderId)).toBe(EMAIL);
    await providerReply(h, job, { pdfs: [invoicePdf()] });
    expect((await jobOf(h, job.id)).status).toBe('validated');
    expect(h.email.sent.filter((m) => m.tag === 'invoice').map((m) => m.to)).toEqual([EMAIL]);
    expect(h.email.sent.map((m) => m.to)).not.toContain(OTHER);
    // Purchase notices too: the payment confirmation went to the verified contact e-mail only.
    expect(h.email.sent.filter((m) => m.tag === 'order_payment_confirmed').map((m) => m.to)).toEqual([EMAIL]);

    // The account knows the address as VERIFIED, and "Mi cuenta" sign-in by e-mail code works with it.
    const customer = (await h.repos.customers.getByLead(leadId))!;
    const contacts = await h.repos.contacts.listForCustomer(customer.id);
    expect(contacts.find((c) => c.value === EMAIL)?.verifiedAt).not.toBeNull();
    expect((await h.services.customerAuth.requestOtp({ email: EMAIL, ip: IP })).status).toBe(
      'sent_if_registered',
    );
    await h.services.customerAuth.flush();
    const otpMail = h.email.sent.filter((m) => m.tag === 'auth_otp').at(-1)!;
    expect(otpMail.to).toBe(EMAIL);
    const otp = /es (\d{6})\./.exec(otpMail.text)![1]!;
    const login = await h.services.customerAuth.verifyOtp({ email: EMAIL, code: otp, ip: IP });
    expect(login).toMatchObject({ ok: true, customerId: customer.id });

    // No code, address or hash in logs or audit rows.
    const audit = JSON.stringify(h.memory?.auditRecords);
    for (const secret of [code, typoCode, EMAIL, TYPO]) {
      for (const line of h.logLines) expect(line).not.toContain(secret);
      expect(audit).not.toContain(secret);
    }
    expect(audit).toContain('"tool":"send_contact_code"');
    expect(audit).toContain('"tool":"verify_contact_code"');
    // Stored: HMACs only.
    expect(JSON.stringify(rows(h))).not.toContain(EMAIL);
    expect(JSON.stringify(rows(h))).not.toContain(code);
  });
});

describe('refusals (distinct, machine-readable codes)', () => {
  it('wrong code (attempts left), too many attempts, expired, not requested', async () => {
    const h = await createHarness();
    const chat = conversation(h, 'conv_cv_refuse_00001');
    const leadId = await newLead(chat);
    const none = await chat('verify_contact_code', { lead_id: leadId, code: '123456' });
    expect(none.error.code).toBe('contact_code_not_requested');

    await chat('send_contact_code', { lead_id: leadId, channel: 'email', email: EMAIL });
    const code = lastContactCode(h, EMAIL);
    const bad = code === '000000' ? '111111' : '000000';
    const wrong = await chat('verify_contact_code', { lead_id: leadId, code: bad });
    expect(wrong.error.code).toBe('contact_code_invalid');
    expect(wrong.error.details).toMatchObject({ attempts_left: 4, channel: 'email' });
    expect(wrong.error.details.customer_message).toMatch(/^Ese código no coincide/);
    for (let i = 0; i < 3; i++)
      expect((await chat('verify_contact_code', { lead_id: leadId, code: bad })).error.code).toBe(
        'contact_code_invalid',
      );
    // 5th wrong code: the code is used up; even the right code no longer works.
    expect((await chat('verify_contact_code', { lead_id: leadId, code: bad })).error.code).toBe(
      'contact_code_attempts_exceeded',
    );
    const after = await chat('verify_contact_code', { lead_id: leadId, code });
    expect(after.error.code).toBe('contact_code_attempts_exceeded');
    expect(after.error.details.locked).toBe(false);

    // A new code; it expires after AUTH_OTP_TTL_MINUTES (10).
    await chat('send_contact_code', { lead_id: leadId, channel: 'email', email: EMAIL });
    const fresh = lastContactCode(h, EMAIL);
    h.clock.advanceMs(10 * 60_000 + 1);
    const expired = await chat('verify_contact_code', { lead_id: leadId, code: fresh });
    expect(expired.error.code).toBe('contact_code_expired');
    expect(expired.error.details.customer_message).toBe(
      'Ese código ya venció. Si quieres, te mando uno nuevo.',
    );
    // Nothing escalated.
    expect(await h.repos.boardTasks.listOpen()).toEqual([]);
  });

  it('daily brake: after OTP_FAILURES_PER_EMAIL_DAY wrong codes the address is locked for the day', async () => {
    const h = await createHarness();
    const chat = conversation(h, 'conv_cv_locked_00001');
    const leadId = await newLead(chat);
    let wrongs = 0;
    while (wrongs < OTP_FAILURES_PER_EMAIL_DAY) {
      await chat('send_contact_code', { lead_id: leadId, channel: 'email', email: EMAIL });
      const bad = lastContactCode(h, EMAIL) === '000000' ? '111111' : '000000';
      for (let i = 0; i < 5 && wrongs < OTP_FAILURES_PER_EMAIL_DAY; i++, wrongs++)
        await chat('verify_contact_code', { lead_id: leadId, code: bad });
    }
    const locked = await chat('send_contact_code', { lead_id: leadId, channel: 'email', email: EMAIL });
    expect(locked.error.code).toBe('contact_code_attempts_exceeded');
    expect(locked.error.details.locked).toBe(true);
    // Another address can still be verified.
    await verifyEmail(h, chat, leadId, OTHER);
  });

  it('send rate limits: per address (15 min / day) and per conversation (hour), DB-backed', async () => {
    const h = await createHarness({
      accounts: { contactCodes: { perValue15m: 3, perValueDay: 10, perConversationHour: 5 } },
    });
    const chat = conversation(h, 'conv_cv_ratelimit_001');
    const leadId = await newLead(chat);
    for (let i = 0; i < 3; i++)
      expect(
        (await chat('send_contact_code', { lead_id: leadId, channel: 'email', email: EMAIL })).data.status,
      ).toBe('code_sent');
    const limited = await chat('send_contact_code', { lead_id: leadId, channel: 'email', email: EMAIL });
    expect(limited.error.code).toBe('contact_code_rate_limited');
    expect(limited.error.details.customer_message).toMatch(/^Ya te mandé varios códigos/);
    expect(codeMails(h, EMAIL)).toHaveLength(3);
    // A corrected address in the same conversation still works, until the conversation limit (5 per hour).
    for (const e of ['a@example.com', 'b@example.com'])
      expect(
        (await chat('send_contact_code', { lead_id: leadId, channel: 'email', email: e })).data.status,
      ).toBe('code_sent');
    expect(
      (await chat('send_contact_code', { lead_id: leadId, channel: 'email', email: 'c@example.com' })).error
        .code,
    ).toBe('contact_code_rate_limited');
    // The per-address limit holds across conversations too.
    const other = conversation(h, 'conv_cv_ratelimit_002');
    const lead2 = await newLead(other);
    expect(
      (await other('send_contact_code', { lead_id: lead2, channel: 'email', email: EMAIL })).error.code,
    ).toBe('contact_code_rate_limited');
    h.clock.advanceMs(15 * 60_000 + 1);
    expect(
      (await other('send_contact_code', { lead_id: lead2, channel: 'email', email: EMAIL })).data.status,
    ).toBe('code_sent');
  });

  it('bound to the conversation: a code or a verification of another chat does not count', async () => {
    const h = await createHarness();
    const a = conversation(h, 'conv_cv_bind_a_00001');
    const b = conversation(h, 'conv_cv_bind_b_00001');
    const leadId = await newLead(a);
    await a('send_contact_code', { lead_id: leadId, channel: 'email', email: EMAIL });
    const code = lastContactCode(h, EMAIL);
    // The same lead id from another conversation: the code is not pending there.
    expect((await b('verify_contact_code', { lead_id: leadId, code })).error.code).toBe(
      'contact_code_not_requested',
    );
    expect((await a('verify_contact_code', { lead_id: leadId, code })).data.status).toBe('verified');
    expect((await a('create_quote', quoteArgs(leadId))).ok).toBe(true);
    expect((await b('create_quote', quoteArgs(leadId))).error.code).toBe('email_not_verified');
    // Verified for one lead does not verify another lead in the same conversation.
    const lead2 = await newLead(a);
    expect((await a('create_quote', quoteArgs(lead2))).error.code).toBe('email_not_verified');
    // Without a correlation id the conversation is the agent identity AND the lead.
    const orch = conversation(h, null, 'sales');
    const lead3 = await newLead(orch);
    await verifyEmail(h, orch, lead3);
    expect((await orch('create_quote', quoteArgs(lead3))).ok).toBe(true);
    const lead4 = await newLead(orch);
    expect((await orch('create_quote', quoteArgs(lead4))).error.code).toBe('email_not_verified');
  });

  it('expiry of the proof: a verification older than 24 h no longer allows a quote', async () => {
    const h = await createHarness();
    const chat = conversation(h, 'conv_cv_proof_ttl_001');
    const leadId = await newLead(chat);
    await verifyEmail(h, chat, leadId);
    h.clock.advanceHours(24);
    expect((await chat('create_quote', quoteArgs(leadId))).error.code).toBe('email_not_verified');
  });

  it('e-mail changed after verification: must be verified again; the order keeps the verified one', async () => {
    const h = await createHarness();
    const chat = conversation(h, 'conv_cv_change_000001');
    const leadId = await newLead(chat);
    await verifyEmail(h, chat, leadId);
    const { orderId, quoteId } = await readyToCharge(chat, leadId);
    expect(
      (
        await chat('set_contact_details', {
          order_id: orderId,
          contact_email: EMAIL,
          customer_confirmed: true,
        })
      ).ok,
    ).toBe(true);
    const changed = await chat('set_contact_details', {
      order_id: orderId,
      contact_email: OTHER,
      customer_confirmed: true,
    });
    expect(changed.error.code).toBe('email_not_verified');
    expect(changed.error.details).toMatchObject({ field: 'contact_email' });
    expect(changed.error.details.next_step).toMatch(/send_contact_code/);
    expect((await h.repos.orderContacts.get(orderId))?.email).toBe(EMAIL);
    // Verified now: accepted, and the QR goes out.
    await verifyEmail(h, chat, leadId, OTHER);
    const ok = await chat('set_contact_details', {
      order_id: orderId,
      contact_email: OTHER,
      customer_confirmed: true,
    });
    expect(ok.data.contact).toMatchObject({ email_verified: true });
    expect((await chat('decline_discount_code', { quote_id: quoteId })).ok).toBe(true);
    expect((await chat('issue_charge', { quote_id: quoteId })).data.status).toBe('charge_issued');
  });

  it('issue_charge refuses a contact without the verification stamp (e.g. recorded before 14 Dec 2026)', async () => {
    const h = await createHarness();
    const chat = conversation(h, 'conv_cv_legacy_000001');
    const leadId = await newLead(chat);
    await verifyEmail(h, chat, leadId);
    const { orderId, quoteId } = await readyToCharge(chat, leadId);
    const now = h.clock.now();
    const legacy: OrderContact = {
      orderId,
      email: OTHER,
      phone: null,
      phoneSource: null,
      confirmedAt: now,
      emailVerifiedAt: null,
      phoneVerifiedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    await h.repos.orderContacts.upsert(legacy);
    const r = await chat('issue_charge', { quote_id: quoteId });
    expect(r.error.code).toBe('email_not_verified');
    expect(r.error.details).toMatchObject({ field: 'contact_email', charged: false });
    expect(h.provider.calls).toHaveLength(0);
  });

  it('invoice e-mail: only a verified one (agent and portal); omitted → the verified contact e-mail', async () => {
    const h = await createHarness();
    const chat = conversation(h, 'conv_cv_invoice_00001');
    const leadId = await newLead(chat);
    await verifyEmail(h, chat, leadId);
    const q = await chat('create_quote', quoteArgs(leadId));
    const orderId = q.data.order_id as string;
    const billing = {
      order_id: orderId,
      document_type: 'NIT',
      document_number: '1000000010',
      legal_name: 'Empresa Cliente Ficticia S.R.L.',
    };
    const refused = await chat('set_billing_details', { ...billing, invoice_email: OTHER });
    expect(refused.error.code).toBe('email_not_verified');
    expect(refused.error.details.field).toBe('invoice_email');
    expect(await h.repos.billingIdentities.get(orderId)).toBeNull();
    expect((await chat('set_billing_details', { ...billing, invoice_email: EMAIL })).ok).toBe(true);
    // Portal path (no conversation): only a verified e-mail contact of the signed-in customer.
    await expect(
      h.services.billing.set({
        orderId,
        data: {
          documentType: 'NIT',
          documentNumber: '1000000010',
          complement: null,
          legalName: 'Empresa Cliente Ficticia S.R.L.',
          invoiceEmail: OTHER,
          invoiceRequested: true,
        },
        actor: 'customer:test',
        source: 'portal',
      }),
    ).rejects.toMatchObject({ code: 'email_not_verified' });
  });
});

describe('mobiles: only the WhatsApp sender number is trusted as is', () => {
  it('WhatsApp lead: its own number needs no code (use_whatsapp_number, or typed out); the e-mail does', async () => {
    const h = await createHarness();
    const chat = conversation(h, null, 'sales');
    const leadId = await newLead(chat, { channel: 'whatsapp', handle: '+59170000001' });
    expect((await chat('create_quote', quoteArgs(leadId))).error.code).toBe('email_not_verified');
    const own = await chat('send_contact_code', { lead_id: leadId, channel: 'phone', phone: '70000001' });
    expect(own.data).toMatchObject({ status: 'not_needed' });
    expect(h.wa?.sent ?? []).toEqual([]);
    await verifyEmail(h, chat, leadId);
    const { orderId, quoteId } = await readyToCharge(chat, leadId);
    const saved = await chat('set_contact_details', {
      order_id: orderId,
      use_whatsapp_number: true,
      contact_email: EMAIL,
      customer_confirmed: true,
    });
    expect(saved.data.contact).toMatchObject({
      phone_source: 'whatsapp',
      phone_verified: true,
      email_verified: true,
    });
    // Typing the same WhatsApp number is the same trusted number.
    const typed = await chat('set_contact_details', {
      order_id: orderId,
      contact_phone: '+591 7000 0001',
      customer_confirmed: true,
    });
    expect(typed.data.contact).toMatchObject({ phone_source: 'whatsapp', phone_verified: true });
    // Another number typed on WhatsApp is NOT the sender's: it needs a code (unavailable here).
    const other = await chat('set_contact_details', {
      order_id: orderId,
      contact_phone: '70000002',
      customer_confirmed: true,
    });
    expect(other.error.code).toBe('phone_verification_unavailable');
    expect((await chat('decline_discount_code', { quote_id: quoteId })).ok).toBe(true);
    expect((await chat('issue_charge', { quote_id: quoteId })).data.status).toBe('charge_issued');
  });

  it('web, no phone channel configured: a typed mobile is refused (phone_verification_unavailable); the e-mail alone buys', async () => {
    const h = await createHarness();
    const chat = conversation(h, 'conv_cv_webphone_0001');
    const leadId = await newLead(chat);
    const send = await chat('send_contact_code', { lead_id: leadId, channel: 'phone', phone: '70000000' });
    expect(send.error.code).toBe('phone_verification_unavailable');
    expect(send.error.details.customer_message).toBe(
      'Por ahora no puedo confirmar celulares desde aquí, así que seguimos solo con tu correo: ahí te llegan todos los ' +
        'avisos.',
    );
    expect(send.error.details.next_step).toMatch(/WITHOUT contact_phone/);
    await verifyEmail(h, chat, leadId);
    const { orderId, quoteId } = await readyToCharge(chat, leadId);
    // The QR asks only for the e-mail (no mobile offered while it cannot be verified).
    const missing = await chat('issue_charge', { quote_id: quoteId });
    expect(missing.error.code).toBe('datos_contacto_faltantes');
    expect(missing.error.details.customer_message).toBe(CONTACT_REQUEST_WEB_EMAIL_ONLY_ES);
    const withPhone = await chat('set_contact_details', {
      order_id: orderId,
      contact_email: EMAIL,
      contact_phone: '70000000',
      customer_confirmed: true,
    });
    expect(withPhone.error.code).toBe('phone_verification_unavailable');
    expect(await h.repos.orderContacts.get(orderId)).toBeNull();
    expect(
      (
        await chat('set_contact_details', {
          order_id: orderId,
          contact_email: EMAIL,
          customer_confirmed: true,
        })
      ).ok,
    ).toBe(true);
    expect((await chat('decline_discount_code', { quote_id: quoteId })).ok).toBe(true);
    expect((await chat('issue_charge', { quote_id: quoteId })).data.status).toBe('charge_issued');
  });

  it('web with the WhatsApp authentication template: a typed mobile is verified by a code; an unapproved template is unavailable', async () => {
    const h = await createHarness({ whatsapp: true, phoneCodesTemplate: 'contact_code' });
    const chat = conversation(h, 'conv_cv_webphone_0002');
    const leadId = await newLead(chat);
    await verifyEmail(h, chat, leadId);
    const { orderId, quoteId } = await readyToCharge(chat, leadId);
    const refused = await chat('set_contact_details', {
      order_id: orderId,
      contact_email: EMAIL,
      contact_phone: '70000000',
      customer_confirmed: true,
    });
    expect(refused.error.code).toBe('phone_not_verified');
    const sent = await chat('send_contact_code', { lead_id: leadId, channel: 'phone', phone: '7000-0000' });
    expect(sent.data).toMatchObject({ status: 'code_sent', phone_masked: '+59…00' });
    // Sent as the AUTHENTICATION template (code = body + copy-code button), never as free text.
    const auth = (h.wa?.sent ?? []).filter((m) => m.type === 'authentication');
    expect(auth).toHaveLength(1);
    expect(auth[0]).toMatchObject({ to: '+59170000000', auth: { name: 'contact_code', language: 'es' } });
    const code = lastPhoneCode(h, '+59170000000');
    expect(JSON.stringify(sent)).not.toContain(code);
    expect((await chat('verify_contact_code', { lead_id: leadId, code, channel: 'phone' })).data.status).toBe(
      'verified',
    );
    const ok = await chat('set_contact_details', {
      order_id: orderId,
      contact_email: EMAIL,
      contact_phone: '70000000',
      customer_confirmed: true,
    });
    expect(ok.data.contact).toMatchObject({ phone_source: 'customer', phone_verified: true });
    expect((await chat('decline_discount_code', { quote_id: quoteId })).ok).toBe(true);
    expect((await chat('issue_charge', { quote_id: quoteId })).data.status).toBe('charge_issued');

    // Template not approved (or not AUTHENTICATION) in WhatsApp Manager: never sent.
    const h2 = await createHarness({
      whatsapp: true,
      phoneCodesTemplate: 'contact_code',
      phoneCodesApproved: false,
    });
    const chat2 = conversation(h2, 'conv_cv_webphone_0003');
    const lead2 = await newLead(chat2);
    const na = await chat2('send_contact_code', { lead_id: lead2, channel: 'phone', phone: '70000000' });
    expect(na.error.code).toBe('phone_verification_unavailable');
    expect(h2.wa?.sent ?? []).toEqual([]);
  });
});

describe('fail closed and privacy', () => {
  it('without the code pepper or an e-mail sender no quote can be created (email_verification_unavailable)', async () => {
    const h = await createHarness({ accounts: { pepper: null } });
    const chat = conversation(h, 'conv_cv_unavail_00001');
    const leadId = await newLead(chat);
    expect(
      (await chat('send_contact_code', { lead_id: leadId, channel: 'email', email: EMAIL })).error.code,
    ).toBe('email_verification_unavailable');
    const q = await chat('create_quote', quoteArgs(leadId));
    expect(q.error.code).toBe('email_verification_unavailable');
    expect(q.error.details.next_step).toMatch(/Do NOT create a quote/);
    expect(await h.repos.orders.listForLead(leadId)).toEqual([]);
  });

  it('the provider refusing the e-mail is reported (no code pending); erasure deletes the codes of the lead', async () => {
    const h = await createHarness();
    const chat = conversation(h, 'conv_cv_privacy_00001');
    const leadId = await newLead(chat);
    h.email.fail = true;
    const failed = await chat('send_contact_code', { lead_id: leadId, channel: 'email', email: EMAIL });
    expect(failed.error.code).toBe('contact_code_send_failed');
    expect((await chat('verify_contact_code', { lead_id: leadId, code: '123456' })).error.code).toBe(
      'contact_code_not_requested',
    );
    h.email.fail = false;
    await verifyEmail(h, chat, leadId);
    expect(rows(h).length).toBeGreaterThan(0);
    await h.services.privacy.eraseSubject(leadId, 'board:test');
    expect(rows(h).filter((r) => r.leadId === leadId)).toEqual([]);
  });
});
