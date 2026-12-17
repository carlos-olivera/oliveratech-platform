import { discountStepNextStep } from '../../src/domain/discount-code.js';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { uuidIds } from '../../src/domain/clock.js';
import { createHttpServer } from '../../src/http/server.js';
import { AgentTokenAuthenticator } from '../../src/mcp/auth.js';
import { createMcpServerForAgent } from '../../src/mcp/server.js';
import type { AgentRole } from '../../src/domain/model.js';
import {
  CONTACT_EMAIL_ON_NEW_DOMAIN_ES,
  CONTACT_REQUEST_WEB_ES,
  CONTACT_REQUEST_WHATSAPP_EMAIL_OPTIONAL_ES,
  CONTACT_REQUEST_WHATSAPP_EMAIL_REQUIRED_ES,
} from '../../src/domain/order-contact.js';
import { customerOrderStatus, CUSTOMER_ORDER_STATUSES } from '../../src/domain/order/customer-status.js';
import { ORDER_STATES } from '../../src/domain/order/state-machine.js';
import {
  confirmContact,
  createHarness,
  type Harness,
  kaiaWebhook,
  lastContactCode,
  lastPhoneCode,
  paidCustomer,
  paidData,
  RecordingAnalyticsSink,
} from '../helpers/harness.js';

/**
 * Incident 2026-12-11 (payment confirmed but the customer never heard about it): the whole money path driven
 * through ToolExecutor exactly as the web agent would — contact details before the QR, «ya pagué» in the same
 * conversation (get_order_status) and in a NEW anonymous chat (find_my_order), notices to the contact e-mail and
 * mobile, and no personal data in any customer-visible result, log line, audit row or analytics event.
 * Fixture data only (example domains, fictitious phones and e-mails).
 */

const DOMAIN = 'example-customer.test';
const ADMIN = `admin@${DOMAIN}`;
const CONTACT_EMAIL = 'cliente.contacto@example.com';
const CONTACT_PHONE_TYPED = '7000-0000';
const CONTACT_PHONE = '+59170000000';
const TEMPLATE = 'service_activated';
/** WhatsApp AUTHENTICATION template of the mobile verification code (WHATSAPP_CONTACT_CODE_TEMPLATE). */
const CODE_TEMPLATE = 'contact_code';
const PAY_THEN_TELL = 'Cuando pagues, escríbeme "ya pagué" y te confirmo.';
const PAY_THEN_TELL_WEB =
  'Cuando pagues, te confirmo aquí mismo. Si no ves la confirmación en unos minutos, escríbeme "ya pagué".';

type Result = { ok: boolean; data?: any; error?: any };

/** One web conversation (ElevenLabs conversation id = X-Correlation-Id) of the web agent. */
function conversation(h: Harness, cid: string, role: AgentRole = 'web_attention') {
  let n = 0;
  return (tool: string, args: unknown) =>
    h.executor.execute(h.as(role, `agent-${role}`), tool, args, `${cid}-req-${++n}`, cid) as Promise<Result>;
}

async function webHarness() {
  const analytics = new RecordingAnalyticsSink();
  const h = await createHarness({
    rc: { balanceMinor: 100_00, realWhatsAppHook: true },
    whatsapp: { licenseActiveTemplate: TEMPLATE },
    workspaceMonthly: true,
    analyticsSink: analytics,
    // Production-shaped ids (`ord_<uuid>`): the visible order reference is their last 12 characters.
    ids: uuidIds,
    // A typed mobile is verified by a WhatsApp authentication code.
    phoneCodesTemplate: CODE_TEMPLATE,
  });
  h.waTemplates?.set(TEMPLATE, 'APPROVED');
  return { h, analytics };
}

/** The customer's e-mail verified in THIS conversation: code e-mailed, typed back in the chat (owner rule, 14 Dec). */
async function verifyEmailInChat(h: Harness, chat: ReturnType<typeof conversation>, leadId: string) {
  const sent = await chat('send_contact_code', { lead_id: leadId, channel: 'email', email: CONTACT_EMAIL });
  expect(sent.ok).toBe(true);
  if (sent.data.status === 'already_verified') return;
  expect(sent.data.status).toBe('code_sent');
  const v = await chat('verify_contact_code', { lead_id: leadId, code: lastContactCode(h, CONTACT_EMAIL) });
  expect(v.data?.status).toBe('verified');
}

/**
 * Starter, 1 month, the example domain: lead → prices → eligibility → e-mail verified by a code → quote → policies →
 * admin e-mail → billing.
 */
async function startPurchase(
  h: Harness,
  chat: ReturnType<typeof conversation>,
  o: { channel?: string; handle?: string } = {},
) {
  const lead = await chat('upsert_lead', {
    channel: o.channel ?? 'web_chat',
    ...(o.handle ? { handle: o.handle } : {}),
  });
  expect(lead.ok).toBe(true);
  const prices = await chat('get_prices', { product_type: 'workspace', sku: 'ws-starter', term_months: 1 });
  expect(prices.ok).toBe(true);
  expect(prices.data.items.length).toBeGreaterThan(0);
  const elig = await chat('check_eligibility', { product_type: 'workspace', facts: { domain: DOMAIN } });
  expect(elig.ok).toBe(true);
  await verifyEmailInChat(h, chat, lead.data.lead_id);
  const q = await chat('create_quote', {
    lead_id: lead.data.lead_id,
    product_type: 'workspace',
    sku: 'ws-starter',
    quantity: 1,
    term_months: 1,
    facts: { domain: DOMAIN },
  });
  expect(q.ok).toBe(true);
  expect(q.data.order_state).toBe('quoted');
  const orderId = q.data.order_id as string;
  const quoteId = q.data.quote.quote_id as string;
  expect((await chat('get_policy', { policy_key: 'refunds' })).ok).toBe(true);
  const acc = await chat('accept_quote_terms', {
    order_id: orderId,
    quote_id: quoteId,
    accepted_policies: q.data.quote.policies_to_disclose,
  });
  expect(acc.ok).toBe(true);
  const values = { domain: DOMAIN, adminEmail: ADMIN };
  // thread_id: null — what an LLM sends when it has none (broke confirm_provisioning_data on 11 Dec 2026).
  const conf = await chat('confirm_provisioning_data', {
    order_id: orderId,
    values,
    read_back_values: values,
    thread_id: null,
  });
  expect(conf.ok).toBe(true);
  const billing = await chat('set_billing_details', { order_id: orderId, invoice_requested: false });
  expect(billing.ok).toBe(true);
  // Blank invoice: approved wording only; the agent never says «sin factura» and does not bring it up again.
  expect(billing.data.next_step).toContain('«Perfecto, la factura queda en blanco.»');
  expect(billing.data.next_step).not.toMatch(/Registrado "sin factura"|no se emitirá factura/);
  return {
    leadId: lead.data.lead_id as string,
    orderId,
    quoteId,
    amountMinor: q.data.quote.amount_minor as number,
  };
}

/** Signed `charge.paid` through the real HTTP webhook endpoint, then the payment worker and the gate drain. */
async function payOverHttp(h: Harness, quoteId: string) {
  const server = createHttpServer({
    services: h.services,
    executor: h.executor,
    authenticator: new AgentTokenAuthenticator(h.repos.agents),
    logger: h.logger,
    options: {
      mcpMaxBodyBytes: 64 * 1024,
      webhookMaxBodyBytes: 8 * 1024,
      webhookPath: '/webhooks/payments/kaia-pay',
    },
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const ev = kaiaWebhook({
      eventId: `evt_e2e_${quoteId}`,
      type: 'charge.paid',
      data: await paidData(h, quoteId),
      at: h.clock.now(),
    });
    const res = await fetch(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}/webhooks/payments/kaia-pay`,
      { method: 'POST', headers: ev.headers as Record<string, string>, body: ev.rawBody },
    );
    expect(res.status).toBe(200);
    await h.services.paymentEvents.processPending();
    await h.services.rc?.flush();
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

/** Nothing personal or internal in a customer-visible find_my_order result. */
function expectNoLeak(result: unknown, secrets: string[]) {
  const json = JSON.stringify(result);
  for (const s of secrets) expect(json).not.toContain(s);
  expect(json).not.toMatch(/ord_|quo_|chg_|lead_|https?:\/\//);
  expect(json).not.toMatch(/formato|identificador/i);
  expect(Object.keys((result as Result).data).sort()).toEqual(
    expect.arrayContaining(['found', 'status', 'customer_message', 'next_step']),
  );
  for (const k of Object.keys((result as Result).data))
    expect(['found', 'status', 'domain', 'customer_message', 'next_step']).toContain(k);
}

async function connect(h: Harness, role: AgentRole, cid: string | null = null) {
  const server = createMcpServerForAgent({ agentId: `mcp-${role}`, role }, h.executor, () => 'cid-mcp', cid);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

describe('payment pipeline end to end (web agent, incident 2026-12-11)', () => {
  it('contact before the QR → payment → «ya pagué» in the same and in a new chat; notices to the contact; no PII anywhere', async () => {
    const { h, analytics } = await webHarness();
    const chat = conversation(h, 'conv_web_purchase_0001');
    const p = await startPurchase(h, chat);

    // Questions in order: admin e-mail → invoice → contact. The QR waits for the contact.
    const refused = await chat('issue_charge', { quote_id: p.quoteId });
    expect(refused.ok).toBe(false);
    expect(refused.error.code).toBe('datos_contacto_faltantes');
    expect(refused.error.details).toMatchObject({
      channel: 'web',
      missing: ['contact_email'],
      customer_message: CONTACT_REQUEST_WEB_ES,
    });
    expect(refused.error.details.customer_message).toBe(
      'Antes de generar el QR necesito un correo de contacto para avisarte cuando se confirme el pago y se active tu ' +
        'licencia. Si quieres, también puedes dejarme un celular. Solo los usamos para esos avisos.',
    );
    expect(refused.error.details.next_step).toMatch(/set_contact_details/);
    expect(refused.error.details.next_step).toMatch(/customer_confirmed=true/);
    expect(refused.error.details.next_step).toMatch(/issue_charge again with the same quote_id/);
    expect(refused.error.details.next_step).toMatch(/Do not open a case or escalate/);
    expect(h.provider.calls).toHaveLength(0);

    // The admin mailbox on the new domain does not exist yet: refused with the customer text.
    const onDomain = await chat('set_contact_details', {
      order_id: p.orderId,
      contact_email: `Contacto@${DOMAIN}`,
      customer_confirmed: true,
    });
    expect(onDomain.ok).toBe(false);
    expect(onDomain.error.details.problems).toEqual(['contact_email_on_new_domain']);
    expect(onDomain.error.details.customer_message).toBe(CONTACT_EMAIL_ON_NEW_DOMAIN_ES);
    const sub = await chat('set_contact_details', {
      order_id: p.orderId,
      contact_email: `x@mail.${DOMAIN}`,
      customer_confirmed: true,
    });
    expect(sub.error.details.problems).toEqual(['contact_email_on_new_domain']);
    // Without the read-back confirmation the call is invalid (customer_confirmed must be true).
    const unconfirmed = await chat('set_contact_details', {
      order_id: p.orderId,
      contact_email: CONTACT_EMAIL,
    });
    expect(unconfirmed.error.code).toBe('invalid_input');

    // The typed mobile needs its own code (WhatsApp authentication template): refused until verified.
    const unverifiedPhone = await chat('set_contact_details', {
      order_id: p.orderId,
      contact_email: CONTACT_EMAIL,
      contact_phone: CONTACT_PHONE_TYPED,
      customer_confirmed: true,
    });
    expect(unverifiedPhone.error.code).toBe('phone_not_verified');
    const phoneSent = await chat('send_contact_code', {
      lead_id: p.leadId,
      channel: 'phone',
      phone: CONTACT_PHONE_TYPED,
    });
    expect(phoneSent.data).toMatchObject({ status: 'code_sent', phone_masked: '+59…00' });
    const phoneOk = await chat('verify_contact_code', {
      lead_id: p.leadId,
      channel: 'phone',
      code: lastPhoneCode(h, CONTACT_PHONE),
    });
    expect(phoneOk.data.status).toBe('verified');

    const saved = await chat('set_contact_details', {
      order_id: p.orderId,
      contact_email: ` ${CONTACT_EMAIL.toUpperCase()} `,
      contact_phone: CONTACT_PHONE_TYPED,
      customer_confirmed: true,
    });
    expect(saved.ok).toBe(true);
    expect(saved.data).toEqual({
      status: 'saved',
      contact: {
        email_masked: 'c***@example.com',
        phone_masked: '+59…00',
        phone_source: 'customer',
        email_verified: true,
        phone_verified: true,
      },
      // The discount-code question comes next (17 Dec 2026): never straight to issue_charge while it is pending.
      discount_step: 'pending',
      next_step: discountStepNextStep('pending', p.quoteId),
    });
    expect(saved.data.next_step).toContain('«¿Tienes un código de descuento?»'.slice(1, -1));
    expect(saved.data.next_step).not.toMatch(/^Call issue_charge/);
    expect(JSON.stringify(saved)).not.toContain(CONTACT_EMAIL);
    expect(JSON.stringify(saved)).not.toContain('70000000');
    expect(await h.repos.orderContacts.get(p.orderId)).toMatchObject({
      email: CONTACT_EMAIL,
      phone: CONTACT_PHONE,
      phoneSource: 'customer',
    });

    expect((await chat('decline_discount_code', { quote_id: p.quoteId })).ok).toBe(true);
    const issued = await chat('issue_charge', { quote_id: p.quoteId });
    expect(issued.ok).toBe(true);
    expect(issued.data.status).toBe('charge_issued');
    expect(issued.data.next_step).toContain(`«${PAY_THEN_TELL}»`);
    expect(issued.data.next_step).toContain(`«${PAY_THEN_TELL_WEB}»`);
    expect(issued.data.next_step).toMatch(/get_order_status/);
    // The invoice was left blank: the QR step never says the invoice is e-mailed.
    expect(issued.data.next_step).not.toMatch(/invoice \(factura\) is e-mailed/);
    expect(issued.data.next_step).toMatch(/Do not mention the invoice/);
    const qrPage = issued.data.charge.qr_page_url as string;
    const qrImage = issued.data.charge.qr_image_url as string;
    // Locked after the QR: no change from the chat, a person only if the customer wants.
    const late = await chat('set_contact_details', {
      order_id: p.orderId,
      contact_email: 'otro@example.com',
      customer_confirmed: true,
    });
    expect(late.error.code).toBe('conflict');
    expect(late.error.details.problems).toEqual(['locked']);
    expect(late.error.details.customer_message).toMatch(/ya no se pueden cambiar desde el chat/);

    // «ya pagué» before the webhook, same conversation.
    const before = await chat('get_order_status', { order_id: p.orderId });
    expect(before.ok).toBe(true);
    expect(before.data.customer_status).toBe('pending_payment');
    expect(before.data.customer_message).toMatch(
      /^Todavía no veo el pago confirmado para example-customer\.test\./,
    );
    expect(before.data.customer_message).toMatch(
      /El QR sigue vigente hasta el \d{2}\/\d{2}\/\d{4} \d{2}:\d{2} \(hora de Bolivia\)\./,
    );
    expect(before.data.next_step).toMatch(/Do NOT open a case or escalate/);

    await payOverHttp(h, p.quoteId);
    expect((await h.repos.orders.get(p.orderId))?.state).toBe('active');
    // Reseller provider order placed once, for one month.
    expect(h.rcClient?.placedOrders).toBe(1);
    expect(h.rcClient?.calls[0]).toMatchObject({ orderId: p.orderId, months: 1, seats: 1 });

    // Payment confirmation: the web chat cannot push it, so it went by e-mail to the contact (outbox sent).
    expect(h.email.sent.filter((m) => m.tag === 'order_payment_confirmed').map((m) => m.to)).toEqual([
      CONTACT_EMAIL,
    ]);
    // Licence-active e-mail to the CONTACT e-mail, not the admin mailbox on the new domain.
    const notices = h.email.sent.filter((m) => m.tag === 'rc_license_active');
    expect(notices.map((m) => m.to)).toEqual([CONTACT_EMAIL]);
    expect(h.email.sent.map((m) => m.to)).not.toContain(ADMIN);
    // WhatsApp licence-active template to the contact mobile (template configured and approved).
    const wa = (h.wa?.sent ?? []).filter((m) => m.type === 'template');
    expect(wa).toHaveLength(1);
    expect(wa[0]?.to).toBe(CONTACT_PHONE);
    // The account now knows the contact, verified (both proven by a code): renewals, reminders and sign-in reach it.
    const customer = (await h.repos.customers.getByLead(p.leadId))!;
    const contacts = await h.repos.contacts.listForCustomer(customer.id);
    expect(contacts.map((c) => [c.kind, c.value, c.verifiedAt !== null])).toEqual(
      expect.arrayContaining([
        ['email', CONTACT_EMAIL, true],
        ['phone', CONTACT_PHONE, true],
      ]),
    );

    const after = await chat('get_order_status', { order_id: p.orderId });
    expect(after.data.customer_status).toBe('active');
    expect(after.data.customer_message).toBe(
      '¡Listo! Recibimos tu pago y tu Google Workspace para example-customer.test ya está activo. Te enviamos la ' +
        'confirmación a tu correo de contacto.',
    );

    // A NEW chat (new conversation id, new lead): the visit context carries the QR link this browser was shown.
    const fresh = conversation(h, 'conv_web_newchat_0002');
    expect((await fresh('upsert_lead', { channel: 'web_chat' })).ok).toBe(true);
    const secrets = [
      CONTACT_EMAIL,
      '70000000',
      ADMIN,
      'Cliente',
      String(p.amountMinor),
      p.orderId,
      p.quoteId,
      qrPage,
    ];
    const byQr = await fresh('find_my_order', { qr_link: qrImage });
    expect(byQr.ok).toBe(true);
    expect(byQr.data).toMatchObject({ found: true, status: 'active', domain: DOMAIN });
    expect(byQr.data.customer_message).toMatch(/^¡Listo! Recibimos tu pago/);
    expectNoLeak(byQr, secrets);

    const needEmail = await fresh('find_my_order', { domain: ` WWW.${DOMAIN.toUpperCase()}. ` });
    expect(needEmail.data).toEqual({
      found: false,
      status: 'need_contact_email',
      customer_message: 'Para cuidar tus datos, ¿me confirmas el correo de contacto que diste al comprar?',
      next_step: expect.stringMatching(/find_my_order again with the same domain and contact_email/),
    });
    expectNoLeak(needEmail, secrets);

    const wrong = await fresh('find_my_order', { domain: DOMAIN, contact_email: 'otra.persona@example.com' });
    const unknown = await fresh('find_my_order', { domain: 'unknown-domain.test' });
    expect(wrong.data).toEqual(unknown.data); // no oracle: identical to an unknown domain
    expect(wrong.data).toMatchObject({
      found: false,
      status: 'not_found',
      customer_message:
        'No encuentro una compra reciente con ese dominio. ¿Me confirmas cómo se escribe el dominio?',
    });
    expectNoLeak(wrong, secrets);

    const right = await fresh('find_my_order', {
      domain: DOMAIN,
      contact_email: CONTACT_EMAIL.toUpperCase(),
    });
    expect(right.data).toMatchObject({ found: true, status: 'active', domain: DOMAIN });
    expectNoLeak(right, secrets);

    // The visible order reference (e-mails, «Pedido …» in the payment description) + the domain.
    const refChat = conversation(h, 'conv_web_newchat_0003');
    const ref = p.orderId.slice(-12);
    const needDomain = await refChat('find_my_order', { order_ref: ref });
    expect(needDomain.data).toEqual({
      found: false,
      status: 'need_domain',
      customer_message: '¿Me confirmas también el dominio de esa compra?',
      next_step: expect.stringMatching(/same order_ref and the domain/),
    });
    const byRef = await refChat('find_my_order', { order_ref: ref.toUpperCase(), domain: DOMAIN });
    expect(byRef.data).toMatchObject({ found: true, status: 'active', domain: DOMAIN });
    expectNoLeak(byRef, [...secrets, ref]);
    const refOtherDomain = await refChat('find_my_order', { order_ref: ref, domain: 'unknown-domain.test' });
    expect(refOtherDomain.data).toEqual(unknown.data);
    // The full order id is accepted as a reference (still needs the domain).
    const byId = await refChat('find_my_order', { order_ref: p.orderId, domain: DOMAIN });
    expect(byId.data).toMatchObject({ found: true, status: 'active' });

    // Only the contact e-mail remembered: a one-time code e-mailed to it, dictated back in the same chat.
    const codeChat = conversation(h, 'conv_web_newchat_0004');
    const sent = await codeChat('send_order_lookup_code', { contact_email: CONTACT_EMAIL });
    expect(sent.data).toMatchObject({
      status: 'sent_if_found',
      customer_message:
        'Si hay una compra con ese correo, te acabo de enviar un código de 6 dígitos. ¿Me lo dictas cuando te llegue?',
    });
    await h.services.orderLookup.flush();
    const codeMail = h.email.sent.filter((m) => m.tag === 'order_lookup_code').at(-1)!;
    expect(codeMail.to).toBe(CONTACT_EMAIL);
    const code = /es (\d{6})\./.exec(codeMail.text)![1]!;
    expect(codeMail.text).toBe(
      `Tu código para consultar tu compra en Olivera Tech es ${code}. Vence en 10 minutos. Si no lo pediste, ignora este correo.`,
    );
    const byCode = await codeChat('find_my_order', { lookup_code: `${code.slice(0, 3)} ${code.slice(3)}` });
    expect(byCode.data).toMatchObject({ found: true, status: 'active', domain: DOMAIN });
    expectNoLeak(byCode, [...secrets, code]);
    // One-time: the same code again is refused.
    expect((await codeChat('find_my_order', { lookup_code: code })).data.status).toBe('code_invalid');
    for (const line of h.logLines) expect(line).not.toContain(code);

    // Nobody escalated or opened a case on the customer's behalf.
    expect(h.memory?.snapshot().cases).toEqual([]);
    expect((await h.repos.boardTasks.listOpen()).filter((t) => t.kind === 'escalation')).toEqual([]);

    // No contact data in logs, audit rows or analytics events.
    const audit = JSON.stringify(h.memory?.auditRecords);
    const events = JSON.stringify(analytics.events);
    for (const secret of [CONTACT_EMAIL, CONTACT_PHONE, '70000000', CONTACT_PHONE_TYPED]) {
      for (const line of h.logLines) expect(line).not.toContain(secret);
      expect(audit).not.toContain(secret);
      expect(events).not.toContain(secret);
    }
    // find_my_order logs its outcome only (no domain).
    const lookups = h.logLines.filter((l) => l.includes('"find_my_order"'));
    expect(lookups.length).toBeGreaterThan(0);
    for (const l of lookups) expect(l).not.toContain(DOMAIN);
    expect(audit).toContain('"tool":"find_my_order"');
    expect(audit).toContain('"tool":"send_order_lookup_code"');
  });

  it('a legacy order (no stored contact) is found by domain only', async () => {
    const { h } = await webHarness();
    const chat = conversation(h, 'conv_web_legacy_00001');
    const p = await startPurchase(h, chat);
    await confirmContact(h, p.orderId, { contact_email: CONTACT_EMAIL }, 'web_attention');
    expect((await chat('decline_discount_code', { quote_id: p.quoteId })).ok).toBe(true);
    expect((await chat('issue_charge', { quote_id: p.quoteId })).ok).toBe(true);
    // Orders created before contact details existed have no order_contacts row.
    await h.repos.orderContacts.deleteForOrders([p.orderId]);
    const r = await conversation(h, 'conv_web_legacy_00002')('find_my_order', { domain: DOMAIN });
    expect(r.data).toMatchObject({ found: true, status: 'pending_payment', domain: DOMAIN });
    expect(r.data.customer_message).toBe(
      'Todavía no veo el pago confirmado para example-customer.test. A veces el aviso del banco tarda unos minutos. ' +
        '¿Quieres que lo revise de nuevo en un momento?',
    );
    // Without a stored contact the active message omits the e-mail sentence.
    await payOverHttp(h, p.quoteId);
    const active = await conversation(h, 'conv_web_legacy_00003')('find_my_order', { domain: DOMAIN });
    expect(active.data.customer_message).toBe(
      '¡Listo! Recibimos tu pago y tu Google Workspace para example-customer.test ya está activo.',
    );
  });

  it('rate limits: 5 lookups per conversation per 10 minutes, 10 per domain per hour across conversations', async () => {
    const { h } = await webHarness();
    const one = conversation(h, 'conv_web_ratelimit_001');
    for (let i = 0; i < 5; i++)
      expect((await one('find_my_order', { domain: `nada-${i}.test` })).data.status).toBe('not_found');
    const sixth = await one('find_my_order', { domain: 'nada-6.test' });
    expect(sixth.ok).toBe(true);
    expect(sixth.data).toEqual({
      found: false,
      status: 'rate_limited',
      customer_message: 'Hice varias consultas seguidas. Dame unos minutos y lo reviso de nuevo.',
      next_step: expect.stringMatching(/Do NOT open a case or escalate/),
    });
    h.clock.advanceMs(10 * 60_000 + 1);
    expect((await one('find_my_order', { domain: 'nada-7.test' })).data.status).toBe('not_found');

    // Per domain, across new conversations (a new chat does not reset it).
    for (let i = 0; i < 10; i++)
      expect(
        (
          await conversation(h, `conv_web_domain_${String(i).padStart(4, '0')}`)('find_my_order', {
            domain: DOMAIN,
          })
        ).data.status,
      ).toBe('not_found');
    const eleventh = await conversation(h, 'conv_web_domain_0011')('find_my_order', { domain: DOMAIN });
    expect(eleventh.data.status).toBe('rate_limited');
    h.clock.advanceMs(3_600_000 + 1);
    expect(
      (await conversation(h, 'conv_web_domain_0012')('find_my_order', { domain: DOMAIN })).data.status,
    ).toBe('not_found');
    expect(h.memory?.snapshot().cases).toEqual([]);
  });

  it('WhatsApp lead, OT_WA_REQUIRE_CONTACT_EMAIL=true (default): the QR waits for the confirmed number AND a contact e-mail', async () => {
    const { h } = await webHarness();
    const chat = conversation(h, 'conv_wa_sales_0000001', 'sales');
    const p = await startPurchase(h, chat, { channel: 'whatsapp', handle: '+59170000001' });
    const refused = await chat('issue_charge', { quote_id: p.quoteId });
    expect(refused.error.code).toBe('datos_contacto_faltantes');
    expect(refused.error.details).toMatchObject({
      channel: 'whatsapp',
      missing: ['contact_phone', 'contact_email'],
      customer_message: CONTACT_REQUEST_WHATSAPP_EMAIL_REQUIRED_ES,
    });
    // Owner-approved wording (11 Dec 2026, 12:16): never promises a WhatsApp notice.
    expect(refused.error.details.customer_message).toBe(
      'Te enviaremos por correo la confirmación del pago y de tu licencia. ¿Usamos este número de WhatsApp como ' +
        'celular de contacto? Y pásame tu correo, por favor.',
    );
    expect(JSON.stringify(refused)).not.toContain('Te avisaremos a este número');
    expect(refused.error.details.next_step).toMatch(/use_whatsapp_number=true/);
    expect(refused.error.details.next_step).toMatch(/REQUIRED/);
    // The number alone is not enough while the flag is on.
    const numberOnly = await chat('set_contact_details', {
      order_id: p.orderId,
      use_whatsapp_number: true,
      customer_confirmed: true,
    });
    expect(numberOnly.error.details.problems).toEqual(['missing:contact_email']);
    expect(numberOnly.error.details.customer_message).toBe(CONTACT_REQUEST_WHATSAPP_EMAIL_REQUIRED_ES);
    // An e-mail alone does not confirm the number.
    const emailOnly = await chat('set_contact_details', {
      order_id: p.orderId,
      contact_email: CONTACT_EMAIL,
      customer_confirmed: true,
    });
    expect(emailOnly.error.details.problems).toEqual(['missing:contact_phone']);
    const ok = await chat('set_contact_details', {
      order_id: p.orderId,
      use_whatsapp_number: true,
      contact_email: CONTACT_EMAIL,
      customer_confirmed: true,
    });
    expect(ok.data.contact).toEqual({
      email_masked: expect.stringMatching(/^c.*@example\.com$/),
      phone_masked: '+59…01',
      phone_source: 'whatsapp',
      email_verified: true,
      // The WhatsApp sender's own number is trusted as is (no code).
      phone_verified: true,
    });
    expect((await chat('decline_discount_code', { quote_id: p.quoteId })).ok).toBe(true);
    expect((await chat('issue_charge', { quote_id: p.quoteId })).ok).toBe(true);
  });

  it('WhatsApp lead, OT_WA_REQUIRE_CONTACT_EMAIL=false: the confirmed number is enough, the e-mail optional', async () => {
    const h = await createHarness({
      rc: { balanceMinor: 100_00, realWhatsAppHook: true },
      whatsapp: { licenseActiveTemplate: TEMPLATE },
      workspaceMonthly: true,
      rules: { waRequireContactEmail: false },
    });
    const chat = conversation(h, 'conv_wa_sales_0000002', 'sales');
    const p = await startPurchase(h, chat, { channel: 'whatsapp', handle: '+59170000001' });
    const refused = await chat('issue_charge', { quote_id: p.quoteId });
    expect(refused.error.details).toMatchObject({
      channel: 'whatsapp',
      missing: ['contact_phone'],
      customer_message: CONTACT_REQUEST_WHATSAPP_EMAIL_OPTIONAL_ES,
    });
    expect(refused.error.details.customer_message).toBe(
      '¿Usamos este número de WhatsApp como celular de contacto? Si quieres, también puedes dejarme un correo.',
    );
    const ok = await chat('set_contact_details', {
      order_id: p.orderId,
      use_whatsapp_number: true,
      customer_confirmed: true,
    });
    expect(ok.data.contact).toEqual({
      email_masked: null,
      phone_masked: '+59…01',
      phone_source: 'whatsapp',
      email_verified: false,
      phone_verified: true,
    });
    expect((await chat('decline_discount_code', { quote_id: p.quoteId })).ok).toBe(true);
    expect((await chat('issue_charge', { quote_id: p.quoteId })).ok).toBe(true);
  });

  it('web: the mobile is optional (e-mail alone passes), the e-mail is required; WhatsApp-only flags are refused', async () => {
    const { h } = await webHarness();
    const chat = conversation(h, 'conv_web_variant_00001');
    const p = await startPurchase(h, chat);
    const phoneOnly = await chat('set_contact_details', {
      order_id: p.orderId,
      contact_phone: '70000000',
      customer_confirmed: true,
    });
    expect(phoneOnly.error.code).toBe('datos_contacto_invalidos');
    expect(phoneOnly.error.details.problems).toEqual(['missing:contact_email']);
    expect(phoneOnly.error.details.customer_message).toBe(CONTACT_REQUEST_WEB_ES);
    const waFlag = await chat('set_contact_details', {
      order_id: p.orderId,
      contact_email: CONTACT_EMAIL,
      use_whatsapp_number: true,
      customer_confirmed: true,
    });
    expect(waFlag.error.details.problems).toEqual(['use_whatsapp_number_not_whatsapp_lead']);
    const badPhone = await chat('set_contact_details', {
      order_id: p.orderId,
      contact_email: CONTACT_EMAIL,
      contact_phone: '2-2000000',
      customer_confirmed: true,
    });
    expect(badPhone.error.details.problems).toEqual(['invalid:contact_phone']);
    expect(badPhone.error.details.customer_message).not.toMatch(/formato|identificador/i);
    expect((await chat('issue_charge', { quote_id: p.quoteId })).error.code).toBe('datos_contacto_faltantes');
    const emailOnly = await chat('set_contact_details', {
      order_id: p.orderId,
      contact_email: CONTACT_EMAIL,
      customer_confirmed: true,
    });
    expect(emailOnly.data.contact).toEqual({
      email_masked: 'c***@example.com',
      phone_masked: null,
      phone_source: null,
      email_verified: true,
      phone_verified: false,
    });
    expect((await chat('decline_discount_code', { quote_id: p.quoteId })).ok).toBe(true);
    expect((await chat('issue_charge', { quote_id: p.quoteId })).ok).toBe(true);
  });

  it('"Mi cuenta" renewal for a customer with contacts is not blocked by the contact step', async () => {
    const h = await createHarness();
    const a = await paidCustomer(h, { handle: 'renueva@example.com' });
    const q = await h.services.accounts.createRenewalQuote({
      customerId: a.customer.id,
      subscriptionId: a.subscription!.id,
      seats: null,
      termMonths: null,
      agentId: 'customer:test',
    });
    expect(await h.repos.orderContacts.get(q.order.id)).toBeNull();
    const r = await h.services.accounts.acceptAndCharge({ customerId: a.customer.id, quoteId: q.quote.id });
    expect(r.status).toBe('charge_issued');
  });

  it('get_order_status: a quote id resolves; garbage gives order_not_found with a customer_message (no ids talk)', async () => {
    const { h } = await webHarness();
    const chat = conversation(h, 'conv_web_status_000001');
    const p = await startPurchase(h, chat);
    const byQuote = await chat('get_order_status', { order_id: p.quoteId });
    expect(byQuote.ok).toBe(true);
    expect(byQuote.data.order_id).toBe(p.orderId);
    expect(byQuote.data.customer_status).toBe('pending_payment');
    // No personal data in the status (the contact, admin e-mail, names).
    await confirmContact(
      h,
      p.orderId,
      { contact_email: CONTACT_EMAIL, contact_phone: '70000000' },
      'web_attention',
    );
    const status = JSON.stringify(await chat('get_order_status', { order_id: p.orderId }));
    for (const s of [CONTACT_EMAIL, '70000000', ADMIN]) expect(status).not.toContain(s);

    for (const garbage of [
      'qr_tok_9f8e7d6c5b4a',
      'https://example.invalid/fake-qr/1',
      DOMAIN,
      'chg_000001',
      'ord_999999',
    ]) {
      const r = await chat('get_order_status', { order_id: garbage });
      expect(r.ok).toBe(false);
      expect(r.error.code).toBe('order_not_found');
      expect(r.error.details.customer_message).toBe(
        'No pude revisar tu compra con lo que tengo en esta conversación. ¿Me das el dominio que compraste?',
      );
      expect(r.error.details.next_step).toMatch(/find_my_order/);
      expect(JSON.stringify(r)).not.toMatch(/formato|identificador/i);
    }
    // Internal roles keep the strict behaviour.
    expect((await h.call('ceo', 'get_order_status', { order_id: p.quoteId })).error.code).toBe(
      'invalid_input',
    );
  });

  it('expired QR: get_order_status and find_my_order say expired', async () => {
    const { h } = await webHarness();
    const chat = conversation(h, 'conv_web_expired_00001');
    const p = await startPurchase(h, chat);
    await confirmContact(h, p.orderId, { contact_email: CONTACT_EMAIL }, 'web_attention');
    expect((await chat('decline_discount_code', { quote_id: p.quoteId })).ok).toBe(true);
    const issued = await chat('issue_charge', { quote_id: p.quoteId });
    expect(issued.ok).toBe(true);
    h.clock.advanceMs(16 * 60_000); // the fake QR lives 15 minutes
    const s = await chat('get_order_status', { order_id: p.orderId });
    expect(s.data.customer_status).toBe('expired');
    expect(s.data.customer_message).toBe(
      'El QR de esa compra venció sin que veamos el pago. Si ya pagaste, ¿quieres que una persona del equipo lo ' +
        'revise? Si no, puedo prepararte uno nuevo.',
    );
    const f = await conversation(h, 'conv_web_expired_00002')('find_my_order', {
      qr_link: issued.data.charge.qr_page_url,
      domain: DOMAIN,
    });
    expect(f.data).toMatchObject({ found: true, status: 'expired', domain: DOMAIN });
    // A QR link with another domain is not this order.
    const other = await conversation(h, 'conv_web_expired_00003')('find_my_order', {
      qr_link: issued.data.charge.qr_page_url,
      domain: 'other-customer.test',
    });
    expect(other.data.status).toBe('not_found');
  });

  it('customer status: one mapping covers every real order state', () => {
    for (const state of ORDER_STATES)
      for (const paid of [false, true])
        for (const paymentWindowClosed of [false, true])
          expect(CUSTOMER_ORDER_STATUSES).toContain(
            customerOrderStatus({ state, paid, paymentWindowClosed }),
          );
    expect(customerOrderStatus({ state: 'awaiting_human', paid: true, paymentWindowClosed: false })).toBe(
      'in_review',
    );
    expect(customerOrderStatus({ state: 'awaiting_balance', paid: true, paymentWindowClosed: false })).toBe(
      'activating',
    );
    expect(customerOrderStatus({ state: 'charge_issued', paid: false, paymentWindowClosed: true })).toBe(
      'expired',
    );
  });
});

describe('tool calls through the real MCP server path', () => {
  it('invalid arguments reach the executor: ok:false envelope (no protocol error), audited invalid, customer_message + next_step', async () => {
    const h = await createHarness();
    const client = await connect(h, 'web_attention', 'conv_mcp_invalid_0001');
    const res = await client.callTool({
      name: 'confirm_provisioning_data',
      arguments: { order_id: 'qr_tok_9f8e7d6c5b4a', values: { domain: 1 }, thread_id: null },
    });
    expect(res.isError).toBe(true);
    const env = res.structuredContent as Result;
    expect(env.ok).toBe(false);
    expect(env.error.code).toBe('invalid_input');
    expect(env.error.details).toHaveProperty('customer_message', null);
    expect(env.error.details.next_step).toBe(
      'Fix the arguments yourself from what the customer already said and call the tool again. Never tell the ' +
        'customer about ids, formats, validation or system errors. Do not open a case or escalate because of this.',
    );
    expect(env.error.details.issues.length).toBeGreaterThan(0);
    const last = h.memory!.auditRecords.at(-1)!;
    expect(last).toMatchObject({
      tool: 'confirm_provisioning_data',
      outcome: 'invalid',
      errorCode: 'invalid_input',
    });
    expect(h.logLines.some((l) => l.includes('"outcome":"invalid"'))).toBe(true);

    // Extra keys are still refused (strict), unknown tools are denied and audited.
    const extra = await client.callTool({
      name: 'issue_charge',
      arguments: { quote_id: 'quo_000001', amount_minor: 1 },
    });
    expect((extra.structuredContent as Result).error.code).toBe('invalid_input');
    const unknown = await client.callTool({ name: 'mark_order_paid', arguments: {} });
    expect((unknown.structuredContent as Result).error.code).toBe('forbidden');
    expect(h.memory!.auditRecords.at(-1)).toMatchObject({ tool: 'mark_order_paid', outcome: 'denied' });

    // tools/list still advertises the real JSON schemas.
    const { tools } = await client.listTools();
    const contact = tools.find((t) => t.name === 'set_contact_details')!;
    expect(contact.inputSchema.required).toEqual(expect.arrayContaining(['order_id', 'customer_confirmed']));
    expect(Object.keys(contact.inputSchema.properties ?? {})).toEqual(
      expect.arrayContaining(['contact_email', 'contact_phone', 'use_whatsapp_number']),
    );
    expect((contact.inputSchema as { additionalProperties?: unknown }).additionalProperties).toBe(false);
    await client.close();
  });

  it('null for an optional argument means absent (thread_id: null)', async () => {
    const h = await createHarness();
    const lead = await h.call('web_attention', 'upsert_lead', { channel: 'web_chat' });
    const client = await connect(h, 'web_attention');
    const res = await client.callTool({
      name: 'log_interaction',
      arguments: {
        lead_id: lead.data.lead_id,
        thread_id: null,
        channel: 'web_chat',
        direction: 'internal_note',
        summary: 'nota',
      },
    });
    expect((res.structuredContent as Result).ok).toBe(true);
    // A null on a required key is still invalid.
    const req = await client.callTool({
      name: 'log_interaction',
      arguments: { lead_id: null, channel: 'web_chat', direction: 'internal_note', summary: 'nota' },
    });
    expect((req.structuredContent as Result).error.code).toBe('invalid_input');
    await client.close();
  });

  it('get_order_status / escalate_to_human with a QR token as order_id: ok:false with next_step, so success can never be claimed', async () => {
    const h = await createHarness();
    const client = await connect(h, 'web_attention', 'conv_mcp_garbage_0001');
    for (const [name, args] of [
      ['get_order_status', { order_id: 'qr_tok_9f8e7d6c5b4a' }],
      ['get_order_status', { order_id: 'https://example.invalid/fake-qr/1' }],
      ['escalate_to_human', { reason: 'cliente dice que pagó', order_id: 'qr_tok_9f8e7d6c5b4a' }],
      [
        'open_case',
        {
          lead_id: 'lead_x',
          order_id: 'https://example.invalid/fake-qr/1',
          category: 'billing',
          summary: 'x',
        },
      ],
    ] as const) {
      const res = await client.callTool({ name, arguments: args });
      expect(res.isError).toBe(true);
      const env = res.structuredContent as Result;
      expect(env.ok).toBe(false);
      expect(typeof env.error.details.next_step).toBe('string');
      expect(JSON.stringify(env)).not.toMatch(/case_id|task_id/);
    }
    expect(h.memory?.snapshot().cases).toEqual([]);
    expect(await h.repos.boardTasks.listOpen()).toEqual([]);
    await client.close();
  });

  it('open_case / escalate_to_human descriptions: a person only on request, never claim a case without its id', async () => {
    const h = await createHarness();
    const client = await connect(h, 'web_attention');
    const { tools } = await client.listTools();
    for (const name of ['open_case', 'escalate_to_human']) {
      const d = tools.find((t) => t.name === name)!.description!;
      expect(d).toMatch(/ONLY after the customer explicitly asks for a person/);
      expect(d).toMatch(/never because a tool returned an error/);
      expect(d).toMatch(
        /Never tell the customer that a case or escalation was opened unless this tool returned ok:true/,
      );
    }
    await client.close();
  });
});
