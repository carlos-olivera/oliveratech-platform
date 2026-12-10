import { describe, expect, it } from 'vitest';
import { MemoryEmailSender } from '../../src/adapters/email/index.js';
import { EmailInvoicingProvider } from '../../src/adapters/invoicing/email.js';
import type { InvoicingSettings } from '../../src/application/context.js';
import { loadConfig } from '../../src/config/env.js';
import { createLogger } from '../../src/observability/logger.js';
import {
  createHarness,
  type Harness,
  payQuote,
  quoteAndCharge,
  RecordingAnalyticsSink,
  TEST_ISSUER,
  TEST_PROVIDER_EMAIL,
} from '../helpers/harness.js';
import { invoicePdf, providerReply, signedResendEvent, TEST_BOB_PRICES } from '../helpers/invoicing.js';

/** Invoicing enabled with the mock provider, the fictitious issuer and BOB test prices. */
const H = (inv: Partial<InvoicingSettings> = {}, extra: Parameters<typeof createHarness>[0] = {}) =>
  createHarness({ invoicing: inv, prices: TEST_BOB_PRICES, ...extra });

const SIN_FACTURA = { invoice_requested: false } as const;
const invoiceTasks = async (h: Harness) =>
  (await h.repos.boardTasks.listOpen()).filter((t) => t.kind === 'invoice_due');

/** A paid order; `billing` undefined = the default fictitious NIT buyer, null = nothing recorded. */
async function paidOrder(h: Harness, billing?: Record<string, unknown> | null) {
  const r = await quoteAndCharge(h, {
    lead: { channel: 'email', handle: 'cliente@example.com' },
    termMonths: 12,
    quantity: 3,
    ...(billing !== undefined ? { billing } : {}),
  });
  if (!r.charge.ok) throw new Error(JSON.stringify(r.charge.error));
  await payQuote(h, r.quoteId);
  await h.services.invoicing.runOnce();
  const charge = (await h.repos.charges.getByQuote(r.quoteId))!;
  return { ...r, charge, jobs: await h.repos.invoiceJobs.listForCharge(charge.id) };
}

// ---------------------------------------------------------------- "sin factura"

describe('"sin factura": blank NIT and razón social → no invoice requested', () => {
  it('payment of a "sin factura" order: no job, no invoice_due task, nothing sent; one analytics count', async () => {
    const sink = new RecordingAnalyticsSink();
    const h = await H({}, { analyticsSink: sink });
    const r = await paidOrder(h, SIN_FACTURA);
    expect(r.charge.status).toBe('paid');
    expect(r.jobs).toHaveLength(0);
    expect(await invoiceTasks(h)).toHaveLength(0);
    expect(h.invoicer.submissions).toHaveLength(0);
    const ev = sink.events.filter((e) => e.event === 'invoice_not_requested');
    expect(ev).toHaveLength(1);
    expect(ev[0]!.properties).toMatchObject({ product_type: 'workspace' });
    expect(JSON.stringify(ev[0]!.properties)).not.toMatch(/cliente|@|ord_|chg_/);
    // The entry point is idempotent and agrees.
    expect(await h.services.invoicing.enqueueInvoice(r.orderId)).toEqual({
      status: 'not_requested',
      jobId: null,
      taskId: null,
    });
    expect(await h.repos.invoiceJobs.listForCharge(r.charge.id)).toHaveLength(0);
  });

  it('with invoicing off: still no human task for a "sin factura" order', async () => {
    const h = await H({ enabled: false });
    const r = await paidOrder(h, SIN_FACTURA);
    expect(await invoiceTasks(h)).toHaveLength(0);
    expect((await h.services.invoicing.enqueueInvoice(r.orderId)).status).toBe('not_requested');
  });

  it('a complete identity is never skipped: job (invoicing on) or human task (off)', async () => {
    const on = await H();
    const a = await paidOrder(on); // default fictitious NIT buyer
    expect(a.jobs).toHaveLength(1);
    expect(on.invoicer.submissions).toHaveLength(1);
    const off = await H({ enabled: false });
    await paidOrder(off);
    expect((await invoiceTasks(off)).map((t) => t.reason)).toEqual(['payment_received_issue_tax_invoice']);
  });

  it('no billing identity at all (legacy / INVOICE_REQUIRE_BILLING_IDENTITY=false): unchanged, invoice owed', async () => {
    const off = await H({ enabled: false, requireBillingIdentity: false });
    await paidOrder(off, null);
    expect((await invoiceTasks(off)).map((t) => t.reason)).toEqual(['payment_received_issue_tax_invoice']);
    const on = await H({ requireBillingIdentity: false });
    const r = await paidOrder(on, null);
    // A job is created; the worker sends it to a human (billing identity missing) — never silently dropped.
    expect(r.jobs).toHaveLength(1);
    expect(r.jobs[0]!.needsReviewReason).toBe('billing_identity_missing');
  });

  it('board views: get_order, invoice-jobs listing, privacy export and Mi cuenta data show "sin factura"', async () => {
    const h = await H();
    const r = await paidOrder(h, SIN_FACTURA);
    const o = await h.call('finance_supervisor', 'get_order', { order_id: r.orderId });
    expect(o.data.invoice_choice).toBe('sin_factura');
    const list = await h.services.invoicing.listNotRequested();
    expect(list).toEqual([expect.objectContaining({ orderId: r.orderId, invoice: 'sin_factura' })]);
    const exp = await h.services.privacy.exportSubject(r.leadId);
    expect(exp.billingIdentities).toEqual([
      expect.objectContaining({ orderId: r.orderId, invoiceRequested: false, documentNumber: null }),
    ]);
    const customer = (await h.repos.customers.getByLead(r.leadId))!;
    const ov = await h.services.accounts.overview(customer.id);
    expect(ov.sinFacturaOrderIds).toEqual([r.orderId]);
    // The receipt keeps no fiscal snapshot for a "sin factura" order.
    const receipt = ov.invoices.find((i) => i.kind === 'receipt')!;
    expect(receipt).toMatchObject({ legalName: null, nit: null });
  });

  it('late request (board): a human completes the identity and the invoice starts normally', async () => {
    const h = await H();
    const r = await paidOrder(h, SIN_FACTURA);
    const c = await h.services.crm.openCase({
      leadId: r.leadId,
      orderId: r.orderId,
      category: 'billing',
      summary: 'El cliente pide factura después del pago',
      createdBy: 'board:t',
    });
    const billing = {
      documentType: 'NIT' as const,
      documentNumber: '1000000010',
      legalName: 'Empresa Ficticia',
      invoiceRequested: true,
    };
    const res = await h.services.invoicing.requestLateInvoice({
      orderId: r.orderId,
      caseId: c.id,
      billing,
      boardActor: 'board:t',
    });
    expect(res.status).toBe('enqueued');
    await h.services.invoicing.runOnce();
    expect(h.invoicer.submissions.at(-1)!.text).toContain('Número de documento: 1000000010');
    expect((await h.repos.billingIdentities.get(r.orderId))?.invoiceRequested).toBe(true);
    // Only once, and never for an order that already follows the normal path.
    await expect(
      h.services.invoicing.requestLateInvoice({
        orderId: r.orderId,
        caseId: c.id,
        billing,
        boardActor: 'board:t',
      }),
    ).rejects.toThrow(/already has an invoice job/);
  });

  it('board guards: reissue/add-users refuse a "sin factura" order; listing shows paid orders only', async () => {
    const h = await H();
    const r = await paidOrder(h, SIN_FACTURA);
    const c = await h.services.crm.openCase({
      leadId: r.leadId,
      orderId: r.orderId,
      category: 'billing',
      summary: 'caso de prueba',
      createdBy: 'board:t',
    });
    await expect(
      h.services.invoicing.reissue({
        chargeId: r.charge.id,
        caseId: c.id,
        billing: null,
        boardActor: 'board:t',
      }),
    ).rejects.toThrow(/invoice-request-late/);
    await expect(
      h.services.invoicing.addUsers({
        chargeId: r.charge.id,
        quantity: 3,
        amountMinor: r.charge.amountMinor,
        boardActor: 'board:t',
      }),
    ).rejects.toThrow(/invoice-request-late/);
    // An unpaid "sin factura" order is not listed.
    const unpaid = await quoteAndCharge(h, {
      lead: { channel: 'whatsapp', handle: '+59100000004' },
      billing: SIN_FACTURA,
    });
    expect((await h.services.invoicing.listNotRequested()).map((x) => x.orderId)).toEqual([r.orderId]);
    expect(unpaid.charge.ok).toBe(true);
  });

  it('late request refuses a reversed payment before touching the identity', async () => {
    const h = await H();
    const r = await paidOrder(h, SIN_FACTURA);
    const c = await h.services.crm.openCase({
      leadId: r.leadId,
      orderId: r.orderId,
      category: 'billing',
      summary: 'caso de prueba',
      createdBy: 'board:t',
    });
    const payment = (await h.repos.ledgerReader.findPaymentForCharge(
      r.charge.provider,
      r.charge.providerChargeId!,
    ))!;
    await h.services.finance.reverseEntry(payment.id, 'correction', 'board:t');
    await expect(
      h.services.invoicing.requestLateInvoice({
        orderId: r.orderId,
        caseId: c.id,
        billing: { documentType: 'NIT', documentNumber: '1000000010', legalName: 'Empresa Ficticia' },
        boardActor: 'board:t',
      }),
    ).rejects.toThrow(/verified payment/);
    expect((await h.repos.billingIdentities.get(r.orderId))?.invoiceRequested).toBe(false);
  });

  it('agents cannot record "sin factura" after the QR (locked → case), and never by omission', async () => {
    const h = await H();
    const r = await quoteAndCharge(h); // complete NIT identity, QR issued
    const x = await h.call('sales', 'set_billing_details', { order_id: r.orderId, ...SIN_FACTURA });
    expect(x.data.status).toBe('locked_case_opened');
    expect((await h.repos.billingIdentities.get(r.orderId))?.invoiceRequested).toBe(true);
    // Only an e-mail, no NIT, no name and no explicit choice: refused as missing, nothing recorded.
    const fresh = await quoteAndCharge(h, {
      lead: { channel: 'whatsapp', handle: '+59100000003' },
      billing: null,
    });
    expect(fresh.charge.error.code).toBe('datos_facturacion_faltantes');
    const only = await h.call('sales', 'set_billing_details', {
      order_id: fresh.orderId,
      invoice_email: 'cliente@example.com',
    });
    expect(only.error.code).toBe('datos_facturacion_faltantes');
    expect(await h.repos.billingIdentities.get(fresh.orderId)).toBeNull();
  });
});

// ---------------------------------------------------------------- production smoke test

const quietLogger = () => createLogger({ sink: () => undefined });

/** Production-like: e-mail provider + inbound on, INVOICING_ENABLED=false, no issuer config. */
async function smokeHarness() {
  const providerMail = new MemoryEmailSender();
  const h = await createHarness({
    prices: TEST_BOB_PRICES,
    invoicing: {
      enabled: false,
      issuer: null,
      provider: new EmailInvoicingProvider({
        sender: providerMail,
        from: 'Facturación <facturacion@facturas.example.com>',
        to: TEST_PROVIDER_EMAIL,
        logger: quietLogger(),
      }),
    },
  });
  return { h, providerMail };
}

describe('board smoke test: live round-trip without a charge (INVOICING_ENABLED=false, no issuer)', () => {
  it('sends the PRUEBA request to the provider address only, with Message-ID and idempotency key', async () => {
    const { h, providerMail } = await smokeHarness();
    const r = await h.services.invoiceSmoke.create({
      deliveryEmail: 'Operador@Example.com',
      boardActor: 'board:t',
    });
    expect(r).toEqual({
      jobId: expect.stringMatching(/^ivs_/),
      reference: expect.stringMatching(/^OT-FAC-[0-9A-HJKMNP-TV-Z]{6}$/),
      resendEmailId: 'fake-1',
      status: 'sent_to_provider',
    });
    expect(JSON.stringify(r)).not.toContain('@');
    expect(providerMail.sent).toHaveLength(1);
    const m = providerMail.sent[0]!;
    expect(m.to).toBe(TEST_PROVIDER_EMAIL);
    expect(m.subject).toBe(`PRUEBA - Solicitud de factura ${r.reference}`);
    expect(m.text.split('\n')[0]).toBe('PRUEBA: no emitir factura');
    expect(m.text).toContain('Código de producto: TEST-SMOKE\nCantidad: 1\nPrecio unitario: Bs 1,00');
    expect(m.text).toContain('Número de documento: 0000000\nRazón social: PRUEBA');
    expect(m.text).not.toContain('Correo del cliente');
    expect(m.headers?.['Message-ID']).toMatch(/^<ot-fac-[0-9a-z]{6}\.[0-9a-f]{18}@facturas\.example\.com>$/);
    expect(m.idempotencyKey).toMatch(/^ot-fac-[0-9a-z]{6}-smoke-0$/);
    expect(m.tag).toBe('invoice_smoke_request');
    // Nothing of a real order exists or changed.
    expect(await h.repos.invoiceJobs.list({ status: null, limit: 10 })).toHaveLength(0);
  });

  it('accepts a PDF reply from an aligned-DKIM sender, stores it as test, delivers to the stored address only', async () => {
    const { h } = await smokeHarness();
    const r = await h.services.invoiceSmoke.create({
      deliveryEmail: 'operador@example.com',
      boardActor: 'board:t',
    });
    const job = (await h.repos.invoiceSmokeJobs.get(r.jobId))!;
    const pdf = invoicePdf('0000000');
    const reply = await providerReply(h, job, {
      pdfs: [pdf],
      dmarc: null,
      dkim: 'pass',
      dkimDomain: 'provider.example',
    });
    expect(reply.webhook).toMatchObject({ status: 200, queued: true });
    const st = await h.services.invoiceSmoke.status(r.jobId);
    expect(st).toMatchObject({
      status: 'validated',
      matchMethod: 'header',
      pdfCheck: 'ok',
      contentCheck: 'skipped_for_test',
      delivered: true,
    });
    expect(st.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(st)).not.toContain('@');
    // Stored marked as test; no invoices row, no customer, no order touched.
    const stored = (await h.repos.invoiceSmokeJobs.get(r.jobId))!;
    expect(h.storage.docs.get(stored.pdfRef!)).toMatchObject({ isTest: true, contentCheck: null });
    expect(h.memory!.snapshot().invoices).toEqual([]);
    expect(await h.repos.invoiceJobs.list({ status: null, limit: 10 })).toHaveLength(0);
    // Delivered once, to the address given at creation, with the PDF.
    const delivered = h.email.sent.filter((m) => m.tag === 'invoice_smoke');
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.to).toBe('operador@example.com');
    expect(delivered[0]!.subject).toBe(`PRUEBA - Factura de prueba ${r.reference}`);
    expect(Buffer.from(delivered[0]!.attachments![0]!.content).equals(pdf)).toBe(true);
    const inbound = (await h.repos.inboundEmails.list({ status: null, limit: 5 }))[0]!;
    expect(inbound).toMatchObject({ status: 'accepted', smokeJobId: r.jobId, matchedJobId: null });
    // A second PDF: duplicate, never delivered again; one task for a human.
    await providerReply(h, job, { pdfs: [invoicePdf('0000001')] });
    expect(h.email.sent.filter((m) => m.tag === 'invoice_smoke')).toHaveLength(1);
    expect((await h.repos.inboundEmails.list({ status: 'duplicate', limit: 5 })).length).toBe(1);
    expect((await invoiceTasks(h)).map((t) => t.reason)).toEqual(['invoice_smoke_duplicate_reply']);
  });

  it('a smoke reply needing review can never be routed by the board to a real job', async () => {
    const { h } = await smokeHarness();
    const r = await h.services.invoiceSmoke.create({
      deliveryEmail: 'operador@example.com',
      boardActor: 'board:t',
    });
    const job = (await h.repos.invoiceSmokeJobs.get(r.jobId))!;
    await providerReply(h, job, { pdfs: [Buffer.from('not a pdf')] });
    const row = (await h.repos.inboundEmails.list({ status: 'needs_review', limit: 1 }))[0]!;
    expect(row.smokeJobId).toBe(r.jobId);
    await expect(
      h.services.invoiceInbound.acceptInbound({ inboundId: row.id, jobId: 'ivj_any', boardActor: 'board:t' }),
    ).rejects.toThrow(/smoke test/);
    expect((await h.repos.inboundEmails.get(row.id))?.status).toBe('needs_review');
  });

  it('same sender checks: unauthenticated or non-allow-listed replies are rejected, nothing delivered', async () => {
    const { h } = await smokeHarness();
    const r = await h.services.invoiceSmoke.create({
      deliveryEmail: 'operador@example.com',
      boardActor: 'board:t',
    });
    const job = (await h.repos.invoiceSmokeJobs.get(r.jobId))!;
    await providerReply(h, job, { dmarc: 'fail', dkim: 'pass', dkimDomain: 'elsewhere.example' });
    await providerReply(h, job, { from: 'Otro <otro@spoof.example>' });
    expect((await h.repos.inboundEmails.list({ status: 'rejected_sender', limit: 5 })).length).toBe(2);
    expect((await h.services.invoiceSmoke.status(r.jobId)).status).toBe('sent_to_provider');
    // Invalid PDF → needs review (the job can still validate with a later good reply).
    await providerReply(h, job, { pdfs: [Buffer.from('not a pdf')] });
    expect(await h.services.invoiceSmoke.status(r.jobId)).toMatchObject({
      status: 'needs_review',
      pdfCheck: 'invalid_pdf',
    });
    expect(h.email.sent.filter((m) => m.tag === 'invoice_smoke')).toHaveLength(0);
    await providerReply(h, job, { inReplyTo: null });
    expect(await h.services.invoiceSmoke.status(r.jobId)).toMatchObject({
      status: 'validated',
      matchMethod: 'subject',
    });
  });

  it('works through the HTTP-less inbound path with INVOICING_ENABLED=false; real replies stay unmatched', async () => {
    const { h } = await smokeHarness();
    expect(h.services.invoiceInbound.enabled).toBe(true);
    await providerReply(h, null, { subject: 'RE: Solicitud de factura OT-FAC-ZZZZZZ' });
    const row = (await h.repos.inboundEmails.list({ status: null, limit: 1 }))[0]!;
    expect(row).toMatchObject({ status: 'needs_review', reason: 'unmatched' });
  });

  it('requires the e-mail provider and the inbound webhook; validates the operator address', async () => {
    const mock = await H({ enabled: false, issuer: null });
    await expect(
      mock.services.invoiceSmoke.create({ deliveryEmail: 'operador@example.com', boardActor: 'board:t' }),
    ).rejects.toThrow(/INVOICING_PROVIDER=email/);
    const { h } = await smokeHarness();
    await expect(
      h.services.invoiceSmoke.create({ deliveryEmail: 'not-an-address', boardActor: 'board:t' }),
    ).rejects.toThrow(/customer-email/);
    const noInbound = await createHarness({
      invoicing: {
        enabled: false,
        issuer: null,
        provider: new EmailInvoicingProvider({
          sender: new MemoryEmailSender(),
          from: 'Facturación <facturacion@facturas.example.com>',
          to: TEST_PROVIDER_EMAIL,
          logger: quietLogger(),
        }),
        inbound: { enabled: false } as never,
      },
    });
    await expect(
      noInbound.services.invoiceSmoke.create({
        deliveryEmail: 'operador@example.com',
        boardActor: 'board:t',
      }),
    ).rejects.toThrow(/INVOICE_INBOUND_ENABLED/);
  });

  it('a send refused by the e-mail service is recorded (send_failed), no retry loop', async () => {
    const providerMail = new MemoryEmailSender();
    providerMail.fail = true;
    const h = await createHarness({
      invoicing: {
        enabled: false,
        issuer: null,
        provider: new EmailInvoicingProvider({
          sender: providerMail,
          from: 'Facturación <facturacion@facturas.example.com>',
          to: TEST_PROVIDER_EMAIL,
          logger: quietLogger(),
        }),
      },
    });
    const r = await h.services.invoiceSmoke.create({
      deliveryEmail: 'operador@example.com',
      boardActor: 'board:t',
    });
    expect(r).toMatchObject({ status: 'send_failed', resendEmailId: null });
    expect((await h.services.invoiceSmoke.status(r.jobId)).status).toBe('send_failed');
  });

  it('a bounce of the smoke request is recorded on the smoke job', async () => {
    const { h } = await smokeHarness();
    const r = await h.services.invoiceSmoke.create({
      deliveryEmail: 'operador@example.com',
      boardActor: 'board:t',
    });
    await h.services.invoiceInbound.ingestWebhook(
      signedResendEvent(
        { type: 'email.bounced', data: { email_id: r.resendEmailId } },
        { at: h.clock.now() },
      ),
    );
    expect(await h.services.invoiceSmoke.status(r.jobId)).toMatchObject({
      status: 'needs_review',
      pdfCheck: 'provider_request_bounced',
    });
  });
});

describe('configuration: inbound and the e-mail provider without the issuer data', () => {
  const smokeEnv = {
    INVOICING_PROVIDER: 'email',
    RESEND_API_KEY: 're_REPLACE_ME_fixture',
    AUTH_EMAIL_FROM: 'Cuenta <cuenta@example.com>',
    INVOICE_PROVIDER_EMAIL: 'facturas@provider.example',
    INVOICE_PROVIDER_FROM: 'Facturación <facturacion@facturas.example.com>',
    RESEND_WEBHOOK_SECRET: 'whsec_UkVQTEFDRV9NRV9maXh0dXJlX2tleQ==',
  };

  it('email provider + inbound with INVOICING_ENABLED=false need no INVOICE_ISSUER_CONFIG_JSON', () => {
    const c = loadConfig({ ...smokeEnv, INVOICE_INBOUND_ENABLED: 'true' });
    expect(c).toMatchObject({ INVOICING_ENABLED: false, INVOICE_INBOUND_ENABLED: true });
    expect(c.INVOICE_ISSUER_CONFIG_JSON).toBeUndefined();
    expect(loadConfig(smokeEnv).INVOICING_PROVIDER).toBe('email');
  });

  it('INVOICING_ENABLED=true still requires the issuer data (and a provider)', () => {
    expect(() => loadConfig({ ...smokeEnv, INVOICING_ENABLED: 'true' })).toThrow(
      /INVOICE_ISSUER_CONFIG_JSON/,
    );
    expect(() =>
      loadConfig({
        ...smokeEnv,
        INVOICING_ENABLED: 'true',
        INVOICE_ISSUER_CONFIG_JSON: JSON.stringify(TEST_ISSUER),
      }),
    ).not.toThrow();
    expect(() =>
      loadConfig({ INVOICING_ENABLED: 'true', INVOICE_ISSUER_CONFIG_JSON: JSON.stringify(TEST_ISSUER) }),
    ).toThrow(/INVOICING_PROVIDER/);
  });

  it('inbound still requires its secrets and a provider', () => {
    expect(() => loadConfig({ INVOICE_INBOUND_ENABLED: 'true' })).toThrow(/RESEND_WEBHOOK_SECRET/);
    expect(() =>
      loadConfig({ ...smokeEnv, INVOICING_PROVIDER: 'none', INVOICE_INBOUND_ENABLED: 'true' }),
    ).toThrow(/INVOICE_INBOUND_ENABLED/);
  });
});
