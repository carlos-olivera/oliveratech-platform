import { describe, expect, it } from 'vitest';
import { loadConfig, ConfigError, issuerConfigFromJson } from '../../src/config/env.js';
import type { DomainError } from '../../src/domain/errors.js';
import {
  amountToSpanishWords,
  ANONYMOUS_LEGAL_NAME,
  buildInvoiceDraft,
  type BillingIdentity,
  canVoid,
  DraftRefused,
  fiscalBillingSnapshot,
  integerToSpanishWords,
  NOMINATIVE_THRESHOLD_MINOR,
  normalizeBillingIdentity,
  slaBreach,
  voidDeadlineDay,
} from '../../src/domain/invoicing.js';
import { AGENT_ROLES } from '../../src/domain/model.js';
import { FORBIDDEN_CAPABILITIES } from '../../src/mcp/capabilities.js';
import { ROLE_TOOLS } from '../../src/mcp/roles.js';
import { TOOLS } from '../../src/mcp/tools.js';
import { createLogger } from '../../src/observability/logger.js';
import {
  createHarness,
  type Harness,
  paidCustomer,
  payQuote,
  quoteAndCharge,
  RecordingAnalyticsSink,
  TEST_ISSUER,
} from '../helpers/harness.js';

// ---------------------------------------------------------------- pure rules

describe('amount in Spanish words (SIAT literal)', () => {
  it.each([
    [0, 'Cero 00/100 Bolivianos'],
    [100, 'Uno 00/100 Bolivianos'],
    [2100, 'Veintiuno 00/100 Bolivianos'],
    [10000, 'Cien 00/100 Bolivianos'],
    [100000, 'Mil 00/100 Bolivianos'],
    [125050, 'Mil doscientos cincuenta 50/100 Bolivianos'],
    [100000000, 'Un millón 00/100 Bolivianos'],
  ])('%i minor → %s', (minor, words) => expect(amountToSpanishWords(minor)).toBe(words));

  it('apocopates before mil/millón and composes larger numbers', () => {
    expect(integerToSpanishWords(21000)).toBe('veintiún mil');
    expect(integerToSpanishWords(31_000)).toBe('treinta y un mil');
    expect(integerToSpanishWords(101)).toBe('ciento uno');
    expect(integerToSpanishWords(2_000_000)).toBe('dos millones');
    expect(integerToSpanishWords(1_001_001)).toBe('un millón mil uno');
    expect(integerToSpanishWords(1_000_000_000)).toBe('mil millones');
  });
});

describe('billing identity (SIN nominativity rules)', () => {
  const small = { totalMinor: NOMINATIVE_THRESHOLD_MINOR, currency: 'BOB' };
  const large = { totalMinor: NOMINATIVE_THRESHOLD_MINOR + 1, currency: 'BOB' };
  const code = (f: () => unknown) => {
    try {
      f();
    } catch (e) {
      return (e as DomainError).code;
    }
    return 'ok';
  };

  it('normalizes CI with complement and NIT digits', () => {
    expect(
      normalizeBillingIdentity(
        { documentType: 'CI', documentNumber: ' 0000000 ', complement: '1a', legalName: '  Juan   Perez ' },
        small,
      ),
    ).toMatchObject({
      documentType: 1,
      documentNumber: '0000000',
      complement: '1A',
      legalName: 'Juan Perez',
    });
    expect(
      normalizeBillingIdentity(
        {
          documentType: 'NIT',
          documentNumber: '1000-0000-10',
          legalName: 'Empresa',
          invoiceEmail: 'CLIENTE@Example.com',
        },
        large,
      ),
    ).toMatchObject({ documentType: 5, documentNumber: '1000000010', invoiceEmail: 'cliente@example.com' });
  });

  it('S/N + 0 only when explicitly anonymous and the total is ≤ Bs 1.000', () => {
    expect(normalizeBillingIdentity({ anonymous: true }, small)).toMatchObject({
      anonymous: true,
      legalName: ANONYMOUS_LEGAL_NAME,
      documentNumber: '0',
      documentType: 1,
    });
    expect(code(() => normalizeBillingIdentity({ anonymous: true }, large))).toBe(
      'datos_facturacion_invalidos',
    );
    expect(
      code(() => normalizeBillingIdentity({ anonymous: true }, { totalMinor: 10, currency: 'USD' })),
    ).toBe('datos_facturacion_invalidos');
    // Typing S/N or 0 by hand is not the anonymous choice.
    expect(
      code(() =>
        normalizeBillingIdentity({ documentType: 'CI', documentNumber: '0', legalName: 'X' }, small),
      ),
    ).toBe('datos_facturacion_invalidos');
    expect(
      code(() =>
        normalizeBillingIdentity({ documentType: 'CI', documentNumber: '1234567', legalName: 's/n' }, small),
      ),
    ).toBe('datos_facturacion_invalidos');
  });

  it('99001 for unregistered foreign entities (with OD); 99002/99003 never', () => {
    expect(
      normalizeBillingIdentity(
        { documentType: 'OD', documentNumber: '99001', legalName: 'Foreign Co Ltd' },
        large,
      ),
    ).toMatchObject({ documentType: 4, documentNumber: '99001' });
    expect(
      code(() =>
        normalizeBillingIdentity({ documentType: 'NIT', documentNumber: '99001', legalName: 'X' }, large),
      ),
    ).toBe('datos_facturacion_invalidos');
    for (const n of ['99002', '99003'])
      expect(
        code(() =>
          normalizeBillingIdentity({ documentType: 'OD', documentNumber: n, legalName: 'X' }, large),
        ),
      ).toBe('datos_facturacion_invalidos');
  });

  it('rejects malformed input: complement on NIT, bad NIT, missing name, bad e-mail', () => {
    const base = { documentType: 'NIT' as const, documentNumber: '1000000010', legalName: 'Empresa' };
    expect(code(() => normalizeBillingIdentity({ ...base, complement: '1A' }, large))).toBe(
      'datos_facturacion_invalidos',
    );
    expect(code(() => normalizeBillingIdentity({ ...base, documentNumber: '12A4' }, large))).toBe(
      'datos_facturacion_invalidos',
    );
    expect(code(() => normalizeBillingIdentity({ ...base, legalName: '   ' }, large))).toBe(
      'datos_facturacion_invalidos',
    );
    expect(code(() => normalizeBillingIdentity({ ...base, invoiceEmail: 'no-mail' }, large))).toBe(
      'datos_facturacion_invalidos',
    );
    expect(code(() => normalizeBillingIdentity({ ...base, documentType: null }, large))).toBe(
      'datos_facturacion_invalidos',
    );
  });
});

describe('fiscalBillingSnapshot (invoices.legal_name / invoices.nit from migration 006)', () => {
  const ident = (over: Partial<BillingIdentity> = {}): BillingIdentity => ({
    orderId: 'ord_1',
    documentType: 5,
    documentNumber: '1000000010',
    complement: null,
    legalName: 'Empresa Cliente Ficticia',
    invoiceEmail: null,
    anonymous: false,
    nitVerification: 'not_checked',
    exceptionCode: 0,
    exceptionApprovedBy: null,
    source: 'agent',
    setBy: 'a',
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...over,
  });
  it('stores NIT digits only when the document type is NIT', () => {
    expect(fiscalBillingSnapshot(ident())).toEqual({
      legalName: 'Empresa Cliente Ficticia',
      nit: '1000000010',
    });
  });
  it('leaves nit null for CI, S/N and 99001 (the column only accepts a NIT)', () => {
    expect(
      fiscalBillingSnapshot(ident({ documentType: 1, documentNumber: '0000001', legalName: 'Persona' })),
    ).toEqual({ legalName: 'Persona', nit: null });
    expect(
      fiscalBillingSnapshot(
        ident({ documentType: 1, documentNumber: '0', legalName: ANONYMOUS_LEGAL_NAME, anonymous: true }),
      ),
    ).toEqual({ legalName: ANONYMOUS_LEGAL_NAME, nit: null });
    expect(
      fiscalBillingSnapshot(ident({ documentType: 4, documentNumber: '99001', legalName: 'Foreign Co' })),
    ).toEqual({ legalName: 'Foreign Co', nit: null });
  });
  it('falls back to the customer record when there is no billing identity', () => {
    expect(fiscalBillingSnapshot(null, { legalName: 'De la ficha', nit: '2000000020' })).toEqual({
      legalName: 'De la ficha',
      nit: '2000000020',
    });
    expect(fiscalBillingSnapshot(null)).toEqual({ legalName: null, nit: null });
  });
});

describe('invoice draft: totals always equal the charged amount (v2 and v3)', () => {
  const buyer: BillingIdentity = {
    orderId: 'ord_1',
    documentType: 5,
    documentNumber: '1000000010',
    complement: null,
    legalName: 'Empresa Cliente Ficticia',
    invoiceEmail: null,
    anonymous: false,
    nitVerification: 'not_checked',
    exceptionCode: 0,
    exceptionApprovedBy: null,
    source: 'agent',
    setBy: 'a',
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
  const draft = (amount: number, units: number, taxModel: 'v2_included' | 'v3_transparent') =>
    buildInvoiceDraft({
      externalReference: 'chg_fixture_0001',
      taxModel,
      issuer: TEST_ISSUER,
      charge: { amountMinor: amount, currency: 'BOB' },
      quote: {
        productType: 'workspace',
        sku: 'ws-starter',
        quantity: units,
        termMonths: 1,
        billableUnits: units,
        amountMinor: amount,
        currency: 'BOB',
      },
      skuTitle: 'Plan inicial',
      buyer,
      paidAt: new Date('2026-12-06T14:15:30.000Z'),
    });

  it('v2: unit price VAT-included, quantity = billable units when divisible, otherwise one unit', () => {
    const d = draft(125050, 1, 'v2_included');
    expect(d.lines[0]).toMatchObject({
      quantity: 1,
      unitPriceMinor: 125050,
      subtotalMinor: 125050,
      vatMinor: null,
    });
    expect(d.totalMinor).toBe(125050);
    expect(d.vatTotalMinor).toBe(16257); // 13 % of the VAT-included total, half-up
    expect(d.amountInWords).toBe('Mil doscientos cincuenta 50/100 Bolivianos');
    expect(d.emissionDateLaPaz).toBe('2026-12-06T10:15:30.000');
    expect(d.legends).toContain(
      'Este documento es la Representación Gráfica de un Documento Fiscal Digital emitido en una modalidad de facturación en línea',
    );
    expect(draft(2400, 24, 'v2_included').lines[0]).toMatchObject({ quantity: 24, unitPriceMinor: 100 });
    expect(draft(2401, 24, 'v2_included').lines[0]).toMatchObject({ quantity: 1, unitPriceMinor: 2401 });
  });

  it('v3: net unit price + 13 % VAT, half-up, last line VAT absorbs rounding; total unchanged', () => {
    const d = draft(125050, 1, 'v3_transparent');
    expect(d.lines[0]).toMatchObject({
      quantity: 1,
      unitPriceMinor: 110664,
      subtotalMinor: 110664,
      vatMinor: 14386,
    });
    expect(d.netTotalMinor + d.vatTotalMinor).toBe(125050);
    for (const [amount, units] of [
      [1593, 2],
      [19115, 24],
      [100, 1],
      [113, 1],
      [999_999, 7],
      [2400, 24],
      [1, 1],
    ] as const) {
      const x = draft(amount, units, 'v3_transparent');
      const l = x.lines[0]!;
      expect(l.subtotalMinor + (l.vatMinor ?? 0)).toBe(amount);
      expect(l.unitPriceMinor * l.quantity).toBe(l.subtotalMinor);
      expect(x.totalMinor).toBe(amount);
      // VAT within one centavo per unit of 13 % of the net.
      expect(Math.abs((l.vatMinor ?? 0) - Math.round(l.subtotalMinor * 0.13))).toBeLessThanOrEqual(
        Math.max(1, Math.ceil(l.quantity / 2)),
      );
    }
  });

  it('refuses inconsistencies (→ human)', () => {
    expect(() =>
      buildInvoiceDraft({
        externalReference: 'chg_x_000001',
        taxModel: 'v2_included',
        issuer: TEST_ISSUER,
        charge: { amountMinor: 1000, currency: 'BOB' },
        quote: {
          productType: 'workspace',
          sku: 'ws-starter',
          quantity: 1,
          termMonths: 1,
          billableUnits: 1,
          amountMinor: 999,
          currency: 'BOB',
        },
        skuTitle: 'x',
        buyer,
        paidAt: new Date(),
      }),
    ).toThrow(DraftRefused);
    expect(() =>
      buildInvoiceDraft({
        externalReference: 'chg_x_000001',
        taxModel: 'v2_included',
        issuer: TEST_ISSUER,
        charge: { amountMinor: NOMINATIVE_THRESHOLD_MINOR + 1, currency: 'BOB' },
        quote: {
          productType: 'workspace',
          sku: 'ws-starter',
          quantity: 1,
          termMonths: 1,
          billableUnits: 1,
          amountMinor: NOMINATIVE_THRESHOLD_MINOR + 1,
          currency: 'BOB',
        },
        skuTitle: 'x',
        buyer: { ...buyer, anonymous: true, documentType: 1, documentNumber: '0', legalName: 'S/N' },
        paidAt: new Date(),
      }),
    ).toThrow(DraftRefused);
  });
});

describe('void window and same-day rule', () => {
  it('5th business day of the following month (weekends skipped, holidays not)', () => {
    expect(voidDeadlineDay('2026-12-06')).toBe('2027-01-07'); // 1 Jan 2027 is a Friday
    expect(voidDeadlineDay('2026-03-31')).toBe('2026-04-07');
    expect(canVoid('2026-12-06', new Date('2027-01-07T23:00:00-04:00'))).toBe(true);
    expect(canVoid('2026-12-06', new Date('2027-01-08T00:00:00-04:00'))).toBe(false);
  });

  it('SLA minutes or the cutoff hour of the payment day', () => {
    const o = { slaMinutes: 60, cutoffHour: 20 };
    const paid = new Date('2026-12-06T13:00:00Z'); // 09:00 La Paz
    expect(slaBreach(paid, new Date('2026-12-06T13:59:00Z'), o)).toBeNull();
    expect(slaBreach(paid, new Date('2026-12-06T14:00:00Z'), o)).toBe('sla_exceeded');
    const late = new Date('2026-12-06T23:30:00Z'); // 19:30 La Paz
    expect(slaBreach(late, new Date('2026-12-07T00:00:00Z'), { slaMinutes: 120, cutoffHour: 20 })).toBe(
      'same_day_cutoff',
    );
    const afterCutoff = new Date('2026-12-07T00:30:00Z'); // 20:30 La Paz: only the SLA applies
    expect(slaBreach(afterCutoff, new Date('2026-12-07T01:00:00Z'), o)).toBeNull();
  });
});

// ---------------------------------------------------------------- flows

/** A paid order with the default (NIT) billing identity, invoicing enabled with the mock provider. */
async function invoiced(h: Harness, o: Parameters<typeof quoteAndCharge>[1] = {}) {
  const r = await quoteAndCharge(h, {
    lead: { channel: 'email', handle: 'cliente@example.com' },
    termMonths: 12,
    ...o,
  });
  if (!r.charge.ok) throw new Error(JSON.stringify(r.charge.error));
  await payQuote(h, r.quoteId);
  await h.services.invoicing.runOnce();
  const charge = (await h.repos.charges.getByQuote(r.quoteId))!;
  const jobs = await h.repos.invoiceJobs.listForCharge(charge.id);
  return { ...r, charge, jobs };
}

const openTasks = async (h: Harness, kind = 'invoice_due') =>
  (await h.repos.boardTasks.listOpen()).filter((t) => t.kind === kind);

describe('billing identity before the QR', () => {
  it('issue_charge refuses without billing identity (Spanish code), works once it is set', async () => {
    const h = await createHarness({ invoicing: {} });
    const r = await quoteAndCharge(h, { billing: null });
    expect(r.charge.ok).toBe(false);
    expect(r.charge.error.code).toBe('datos_facturacion_faltantes');
    expect(r.charge.error.message).toContain('¿A nombre de quién emitimos la factura?');
    expect(h.provider.calls).toHaveLength(0);
    const v = await h.call('sales', 'get_billing_details', { order_id: r.orderId });
    expect(v.data).toMatchObject({ required: true, anonymous_allowed: true, billing: null, locked: false });
    const set = await h.call('sales', 'set_billing_details', {
      order_id: r.orderId,
      document_type: 'CI',
      document_number: '0000001',
      complement: '1A',
      legal_name: 'Persona Ficticia',
    });
    expect(set.data.status).toBe('saved');
    expect(set.data.billing).toMatchObject({
      document_type: 'CI',
      document_number_masked: '***0001',
      complement_set: true,
    });
    expect(JSON.stringify(set.data)).not.toContain('Persona Ficticia');
    expect((await h.call('sales', 'issue_charge', { quote_id: r.quoteId })).ok).toBe(true);
  });

  it('anonymous only when the customer chooses it and the total is ≤ Bs 1.000', async () => {
    const h = await createHarness({ invoicing: {} });
    const small = await quoteAndCharge(h, { billing: { anonymous: true } });
    expect(small.charge.ok).toBe(true);
    const big = await quoteAndCharge(h, {
      lead: { channel: 'whatsapp', handle: '+59100000001' },
      quantity: 11,
      termMonths: 12,
      billing: null,
    });
    const q = await h.repos.quotes.get(big.quoteId);
    expect(q!.amountMinor).toBeGreaterThan(NOMINATIVE_THRESHOLD_MINOR);
    const anon = await h.call('sales', 'set_billing_details', { order_id: big.orderId, anonymous: true });
    expect(anon.error.code).toBe('datos_facturacion_invalidos');
    expect(
      (await h.call('sales', 'get_billing_details', { order_id: big.orderId })).data.anonymous_allowed,
    ).toBe(false);
  });

  it('proposes the customer record (masked) and lets the customer confirm it', async () => {
    const h = await createHarness({ invoicing: {} });
    const first = await paidCustomer(h);
    await h.services.accounts.setBillingData(
      first.customer.id,
      { nit: '1000000010', legalName: 'Empresa Ficticia' },
      'board:t',
    );
    const r = await quoteAndCharge(h, {
      lead: { channel: 'email', handle: 'cliente@example.com' },
      billing: null,
    });
    const v = await h.call('sales', 'get_billing_details', { order_id: r.orderId });
    expect(v.data.customer_record_proposal).toEqual({
      document_type: 'NIT',
      document_number_masked: '******0010',
      legal_name_masked: 'Emp***',
    });
    const ok = await h.call('sales', 'set_billing_details', {
      order_id: r.orderId,
      use_customer_record: true,
    });
    expect(ok.data.status).toBe('saved');
    expect((await h.repos.billingIdentities.get(r.orderId))?.source).toBe('customer_record');
  });

  it('after the QR the identity is locked: a billing case is opened, nothing changes', async () => {
    const h = await createHarness({ invoicing: {} });
    const r = await quoteAndCharge(h);
    const before = await h.repos.billingIdentities.get(r.orderId);
    const x = await h.call('sales', 'set_billing_details', {
      order_id: r.orderId,
      document_type: 'NIT',
      document_number: '2000000020',
      legal_name: 'Otra',
    });
    expect(x.data.status).toBe('locked_case_opened');
    expect((await h.repos.cases.get(x.data.case_id))?.category).toBe('billing');
    expect(await h.repos.billingIdentities.get(r.orderId)).toEqual(before);
  });

  it('NIT verified invalid → QR refused until a human approves the exception (codigoExcepcion = 1)', async () => {
    const h = await createHarness({ invoicing: {} });
    h.invoicer.nitResults.set('1000000010', 'invalid');
    const r = await quoteAndCharge(h);
    expect(r.charge.error.code).toBe('datos_facturacion_nit_invalido');
    await h.services.billing.approveNitException(r.orderId, 'board:t');
    expect((await h.call('sales', 'issue_charge', { quote_id: r.quoteId })).ok).toBe(true);
    await payQuote(h, r.quoteId);
    await h.services.invoicing.runOnce();
    const charge = (await h.repos.charges.getByQuote(r.quoteId))!;
    expect((await h.repos.invoiceJobs.listForCharge(charge.id))[0]?.status).toBe('validated');
  });

  it('customer-scoped web agent: billing tools only on its own orders', async () => {
    const h = await createHarness({ invoicing: {} });
    const a = await paidCustomer(h, { handle: 'a@example.com' });
    const other = await quoteAndCharge(h, {
      lead: { channel: 'whatsapp', handle: '+59100000002' },
      billing: null,
    });
    const link = await h.services.accounts.createAgentHandoff(a.customer.id);
    const cid = 'conv_fixture_billing_0001';
    const token = new URL(link.url).searchParams.get('h');
    expect((await h.executor.execute(h.as('web_attention'), 'resume_handoff', { token }, 'c1', cid)).ok).toBe(
      true,
    );
    const call = (tool: string, args: unknown) =>
      h.executor.execute(h.as('web_attention'), tool, args, 'c2', cid) as Promise<{
        ok: boolean;
        data?: any;
        error?: any;
      }>;
    expect((await call('get_billing_details', { order_id: other.orderId })).error.code).toBe('not_found');
    expect((await call('set_billing_details', { order_id: other.orderId, anonymous: true })).error.code).toBe(
      'not_found',
    );
    // Own renewal order: allowed.
    const q = await call('request_renewal_quote', { subscription_id: a.subscription!.id });
    expect(q.ok).toBe(true);
    expect((await call('get_billing_details', { order_id: q.data.order_id })).ok).toBe(true);
  });
});

describe('invoice job outbox (payment transaction)', () => {
  it('exactly one job per paid charge, written with the payment (no human task); replays add nothing', async () => {
    const h = await createHarness({ invoicing: {} });
    // Provider down: the job stays queued/retrying so we can observe it.
    h.invoicer.behaviour = 'down';
    const r = await quoteAndCharge(h);
    await payQuote(h, r.quoteId);
    const charge = (await h.repos.charges.getByQuote(r.quoteId))!;
    let jobs = await h.repos.invoiceJobs.listForCharge(charge.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ seq: 0, idempotencyKey: charge.id });
    expect(await openTasks(h)).toHaveLength(0);
    // Redelivery of the same payment (new event id): already recorded → no second job.
    await payQuote(h, r.quoteId);
    jobs = await h.repos.invoiceJobs.listForCharge(charge.id);
    expect(jobs).toHaveLength(1);
    expect(await h.repos.invoiceJobs.insertIfNew({ ...jobs[0]!, id: 'ivj_dup' })).toBe(false);
  });

  it('invoicing disabled → today behaviour: invoice_due task, no job', async () => {
    const h = await createHarness();
    const r = await quoteAndCharge(h, { billing: null });
    await payQuote(h, r.quoteId);
    const charge = (await h.repos.charges.getByQuote(r.quoteId))!;
    expect(await h.repos.invoiceJobs.listForCharge(charge.id)).toHaveLength(0);
    expect((await openTasks(h)).map((t) => t.reason)).toEqual(['payment_received_issue_tax_invoice']);
  });
});

describe('worker: validated path', () => {
  it('writes the invoice row, stores PDF + XML with sha256 and e-mails both directly (direct mode)', async () => {
    const sink = new RecordingAnalyticsSink();
    const h = await createHarness({ invoicing: { emailDirectSend: true }, analyticsSink: sink });
    const r = await invoiced(h);
    const job = r.jobs[0]!;
    expect(job).toMatchObject({
      status: 'validated',
      emissionType: 'normal',
      invoiceNumber: '1',
      attempts: 1,
    });
    const inv = (await h.repos.invoices.getByChargeKind(r.charge.id, 'invoice'))!;
    expect(inv).toMatchObject({
      siatNumber: '1',
      cuf: job.cuf,
      status: 'validated',
      jobId: job.id,
      provider: 'mock',
      legalName: 'Empresa Cliente Ficticia S.R.L.',
      nit: '1000000010',
    });
    const pdf = await h.storage.get(inv.pdfRef!);
    const xml = await h.storage.get(inv.xmlRef!);
    expect(pdf?.contentType).toBe('application/pdf');
    expect(pdf!.body.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf!.body.toString('latin1')).toContain('SIN VALIDEZ FISCAL \\227 SANDBOX');
    expect(xml?.contentType).toBe('application/xml');
    expect(inv.pdfSha256).toMatch(/^[0-9a-f]{64}$/);
    const mail = h.email.sent.find((m) => m.tag === 'invoice')!;
    expect(mail.to).toBe('cliente@example.com');
    expect(mail.subject).toBe('Tu factura de Emisor Ficticio N° 1');
    expect(mail.text).toContain(`CUF: ${job.cuf}`);
    expect(mail.text).toContain('El archivo XML adjunto es el documento fiscal digital');
    expect(mail.text).not.toMatch(/https?:\/\//);
    expect(mail.attachments?.map((a) => a.filename)).toEqual(['factura-1.pdf', 'factura-1.xml']);
    expect((await h.repos.invoiceJobs.get(job.id))?.emailedAt).not.toBeNull();
    expect(await openTasks(h)).toHaveLength(0);
    expect(sink.names()).toContain('invoice_issued');
    // Another pass never re-sends.
    await h.services.invoicing.runOnce();
    expect(h.email.sent.filter((m) => m.tag === 'invoice')).toHaveLength(1);
    // Audit: transitions recorded with ids and codes only.
    const audit = h.memory!.auditRecords.filter((a) => a.tool.startsWith('invoice:'));
    expect(audit.map((a) => a.tool)).toContain('invoice:validated');
    expect(JSON.stringify(audit)).not.toMatch(/1000000010|Ficticia|cliente@example\.com/);
  });

  it('approval mode (default): the e-mail waits for the board, then is delivered once', async () => {
    const h = await createHarness({ invoicing: {} });
    const r = await invoiced(h);
    const job = r.jobs[0]!;
    expect(h.email.sent.filter((m) => m.tag === 'invoice')).toHaveLength(0);
    const [msg] = await h.repos.outbox.listForInvoiceJob(job.id);
    expect(msg).toMatchObject({
      status: 'pending_approval',
      templateId: 'invoice_delivery',
      channel: 'email',
    });
    expect((await openTasks(h, 'draft_approval')).some((t) => t.refs.messageId === msg!.id)).toBe(true);
    expect((await h.services.messaging.approveDraft(msg!.id, 'board:t')).status).toBe('sent');
    expect(h.email.sent.filter((m) => m.tag === 'invoice')).toHaveLength(1);
  });

  it('failed delivery is retried by the sweep; a delivered e-mail is never re-sent', async () => {
    const h = await createHarness({ invoicing: { emailDirectSend: true } });
    h.email.fail = true;
    const r = await invoiced(h);
    expect((await h.repos.invoiceJobs.get(r.jobs[0]!.id))?.emailAttempts).toBe(1);
    h.email.fail = false;
    h.clock.advanceMs(6 * 60_000);
    await h.services.invoicing.runOnce();
    expect(h.email.sent.filter((m) => m.tag === 'invoice')).toHaveLength(1);
    h.clock.advanceMs(60 * 60_000);
    await h.services.invoicing.runOnce();
    expect(h.email.sent.filter((m) => m.tag === 'invoice')).toHaveLength(1);
  });
});

describe('worker: no double invoice', () => {
  it('crash/timeout after the provider issued → next attempt queries by key, same document', async () => {
    const h = await createHarness({ invoicing: {} });
    h.invoicer.failAfterIssue = 1;
    const r = await invoiced(h);
    expect(r.jobs[0]).toMatchObject({ status: 'failed_retryable', attempts: 1 });
    h.clock.advanceMs(60_000);
    await h.services.invoicing.runOnce();
    const job = (await h.repos.invoiceJobs.get(r.jobs[0]!.id))!;
    expect(job.status).toBe('validated');
    expect(h.invoicer.docs.size).toBe(1);
    expect(h.invoicer.calls.filter((c) => c.op === 'issue')).toHaveLength(1);
    expect(h.invoicer.calls.filter((c) => c.op === 'status')).toHaveLength(1);
  });

  it('concurrent passes and an expired lease never produce a second document', async () => {
    const h = await createHarness({ invoicing: {} });
    h.invoicer.behaviour = 'down';
    const r = await invoiced(h);
    h.invoicer.behaviour = 'validated';
    h.clock.advanceMs(60_000);
    // A worker crashed while holding the lease (status issuing): another claim waits for the lease.
    const now = h.clock.now();
    const leased = await h.repos.invoiceJobs.claim(
      r.jobs[0]!.id,
      now,
      new Date(now.getTime() + 120_000),
      'dead',
    );
    expect(leased?.status).toBe('issuing');
    expect(
      await h.repos.invoiceJobs.claim(r.jobs[0]!.id, now, new Date(now.getTime() + 120_000), 'other'),
    ).toBeNull();
    h.clock.advanceMs(121_000);
    await Promise.all([h.services.invoicing.runOnce(), h.services.invoicing.runOnce()]);
    expect((await h.repos.invoiceJobs.get(r.jobs[0]!.id))?.status).toBe('validated');
    expect(h.invoicer.docs.size).toBe(1);
    // The dead worker's late finish is refused (lease lost).
    expect(await h.repos.invoiceJobs.finish(r.jobs[0]!.id, 'dead', { status: 'failed_retryable' })).toBe(
      false,
    );
  });

  it('manual record-invoice is refused while an automatic document exists; cancels a never-sent job', async () => {
    const h = await createHarness({ invoicing: {} });
    const r = await invoiced(h);
    await expect(
      h.services.accounts.recordInvoice({
        orderId: r.orderId,
        siatNumber: '9',
        cuf: 'ABCDEF123456',
        pdfRef: null,
        boardActor: 'board:t',
      }),
    ).rejects.toThrow(/already recorded/);
    // Provider down: one attempt, outcome unknown → manual record refused until the provider says not_found.
    const h2 = await createHarness({ invoicing: {} });
    h2.invoicer.behaviour = 'down';
    const r2 = await invoiced(h2);
    const rec = () =>
      h2.services.accounts.recordInvoice({
        orderId: r2.orderId,
        siatNumber: '9',
        cuf: 'ABCDEF123456',
        pdfRef: null,
        boardActor: 'board:t',
      });
    await expect(rec()).rejects.toThrow(/may have/);
    h2.invoicer.behaviour = 'validated';
    await rec();
    expect((await h2.repos.invoiceJobs.get(r2.jobs[0]!.id))?.status).toBe('cancelled');
    h2.clock.advanceHours(1);
    await h2.services.invoicing.runOnce();
    expect(h2.invoicer.docs.size).toBe(0);
  });
});

describe('worker: contingency, rejection, transient errors, SLA', () => {
  it('contingency → one e-mail with the offline representation → validated later (no second e-mail)', async () => {
    const sink = new RecordingAnalyticsSink();
    const h = await createHarness({ invoicing: { emailDirectSend: true }, analyticsSink: sink });
    h.invoicer.behaviour = 'contingency_then_validated';
    const r = await invoiced(h);
    expect(r.jobs[0]).toMatchObject({ status: 'contingency', emissionType: 'contingency' });
    expect((await h.repos.invoices.getByChargeKind(r.charge.id, 'invoice'))?.status).toBe('contingency');
    expect(h.email.sent.filter((m) => m.tag === 'invoice')).toHaveLength(1);
    expect(h.email.sent.at(-1)!.text).toContain('contingencia');
    h.clock.advanceMs(16 * 60_000);
    await h.services.invoicing.runOnce();
    const job = (await h.repos.invoiceJobs.get(r.jobs[0]!.id))!;
    expect(job.status).toBe('validated');
    expect((await h.repos.invoices.getByChargeKind(r.charge.id, 'invoice'))?.status).toBe('validated');
    expect(h.email.sent.filter((m) => m.tag === 'invoice')).toHaveLength(1);
    expect(sink.names()).toEqual(expect.arrayContaining(['invoice_contingency', 'invoice_issued']));
  });

  it('rejected by the provider → invoice_due task with a reason code, no retry', async () => {
    const sink = new RecordingAnalyticsSink();
    const h = await createHarness({ invoicing: {}, analyticsSink: sink });
    h.invoicer.behaviour = 'rejected_invalid_nit';
    const r = await invoiced(h);
    expect(r.jobs[0]?.status).toBe('rejected');
    const [t] = await openTasks(h);
    expect(t?.reason).toBe('invoice_rejected:provider_rejected:sin_nit_invalido');
    expect(t?.refs).toMatchObject({ chargeId: r.charge.id, jobId: r.jobs[0]!.id });
    expect(sink.events.find((e) => e.event === 'invoice_failed')?.properties).toEqual({
      product_type: 'workspace',
      reason: 'rejected',
    });
    h.clock.advanceHours(2);
    await h.services.invoicing.runOnce();
    expect(h.invoicer.calls.filter((c) => c.op === 'issue')).toHaveLength(1);
  });

  it('transient errors back off; after the SLA a human gets the task and automatic issuance stops', async () => {
    const h = await createHarness({ invoicing: { slaMinutes: 60 } });
    h.invoicer.behaviour = 'down';
    const r = await invoiced(h);
    const first = (await h.repos.invoiceJobs.get(r.jobs[0]!.id))!;
    expect(first.status).toBe('failed_retryable');
    expect(first.nextAttemptAt.getTime() - h.clock.now().getTime()).toBe(30_000); // 30 s × jitter 1.0
    h.clock.advanceMs(31_000);
    await h.services.invoicing.runOnce();
    const second = (await h.repos.invoiceJobs.get(r.jobs[0]!.id))!;
    expect(second.attempts).toBe(2);
    expect(second.nextAttemptAt.getTime() - h.clock.now().getTime()).toBe(60_000);
    h.clock.advanceMs(60 * 60_000);
    await h.services.invoicing.runOnce();
    const job = (await h.repos.invoiceJobs.get(r.jobs[0]!.id))!;
    expect(job.escalationReason).toBe('sla_exceeded');
    expect((await openTasks(h)).map((t) => t.reason)).toEqual(['invoice_not_issued:sla_exceeded']);
    const calls = h.invoicer.calls.length;
    h.clock.advanceHours(3);
    await h.services.invoicing.runOnce();
    expect(h.invoicer.calls.length).toBe(calls);
    // The board resumes it once the provider is back: probe by key first, then issue.
    h.invoicer.behaviour = 'validated';
    await h.services.invoicing.retry(job.id, 'board:t');
    await h.services.invoicing.runOnce();
    expect((await h.repos.invoiceJobs.get(job.id))?.status).toBe('validated');
    expect(await openTasks(h)).toHaveLength(0);
  });

  it('same-day cutoff (20:00 La Paz) escalates a payment made before it', async () => {
    const h = await createHarness({ invoicing: { slaMinutes: 240 } });
    h.clock.set('2026-12-06T23:30:00.000Z'); // 19:30 La Paz
    h.invoicer.behaviour = 'down';
    const r = await invoiced(h);
    h.clock.set('2026-12-07T00:00:01.000Z'); // 20:00:01 La Paz
    await h.services.invoicing.runOnce();
    expect((await h.repos.invoiceJobs.get(r.jobs[0]!.id))?.escalationReason).toBe('same_day_cutoff');
    expect((await openTasks(h))[0]?.reason).toBe('invoice_not_issued:same_day_cutoff');
  });

  it('max attempts → human task', async () => {
    const h = await createHarness({ invoicing: { maxAttempts: 2, slaMinutes: 600 } });
    h.invoicer.behaviour = 'down';
    const r = await invoiced(h);
    h.clock.advanceMs(31_000);
    await h.services.invoicing.runOnce();
    expect((await h.repos.invoiceJobs.get(r.jobs[0]!.id))?.escalationReason).toBe('max_attempts');
    expect((await openTasks(h))[0]?.reason).toBe('invoice_not_issued:max_attempts');
  });

  it('missing billing identity at issuance (QR issued before the requirement) → rejected to a human', async () => {
    const h = await createHarness({ invoicing: { requireBillingIdentity: false } });
    const r = await invoiced(h, { billing: null });
    expect(r.jobs[0]?.status).toBe('rejected');
    expect((await openTasks(h))[0]?.reason).toBe('invoice_rejected:draft_billing_identity_missing');
  });
});

describe('anulación only via board, with a case, inside the SIN window; re-issue via board', () => {
  async function setup() {
    const h = await createHarness({ invoicing: { emailDirectSend: true } });
    const r = await invoiced(h);
    const inv = (await h.repos.invoices.getByChargeKind(r.charge.id, 'invoice'))!;
    const c = await h.services.crm.openCase({
      leadId: r.leadId,
      orderId: r.orderId,
      category: 'billing',
      summary: 'NIT equivocado',
      createdBy: 'board:t',
    });
    return { h, r, inv, caseId: c.id };
  }

  it('requires an open case of the same customer and a SIN reason code', async () => {
    const { h, inv } = await setup();
    await expect(
      h.services.invoicing.voidInvoice({
        invoiceId: inv.id,
        reasonCode: 1,
        caseId: 'case_missing',
        boardActor: 'board:t',
      }),
    ).rejects.toThrow(/not found/);
    const other = await quoteAndCharge(h, { lead: { channel: 'whatsapp', handle: '+59100000003' } });
    const foreign = await h.services.crm.openCase({
      leadId: other.leadId,
      category: 'billing',
      summary: 'x',
      createdBy: 'a',
    });
    await expect(
      h.services.invoicing.voidInvoice({
        invoiceId: inv.id,
        reasonCode: 1,
        caseId: foreign.id,
        boardActor: 'board:t',
      }),
    ).rejects.toThrow(/not found/);
  });

  it('voids, drafts (never sends) the customer notice, and re-issues with corrected data', async () => {
    const { h, r, inv, caseId } = await setup();
    const sentBefore = h.email.sent.length;
    await expect(
      h.services.invoicing.voidInvoice({ invoiceId: inv.id, reasonCode: 9, caseId, boardActor: 'board:t' }),
    ).rejects.toThrow(/Reason code/);
    const v = await h.services.invoicing.voidInvoice({
      invoiceId: inv.id,
      reasonCode: 3,
      caseId,
      boardActor: 'board:t',
    });
    expect(v.status).toBe('voided');
    expect(await h.repos.invoices.get(inv.id)).toMatchObject({
      status: 'voided',
      voidReasonCode: 3,
      voidCaseId: caseId,
    });
    expect((await h.repos.outbox.get(v.customerNoticeDraft))?.status).toBe('pending_approval');
    expect(h.email.sent.length).toBe(sentBefore);
    const re = await h.services.invoicing.reissue({
      chargeId: r.charge.id,
      caseId,
      billing: { documentType: 'NIT', documentNumber: '2000000020', legalName: 'Nombre Corregido' },
      boardActor: 'board:t',
    });
    expect(re.idempotencyKey).toBe(`${r.charge.id}-r1`);
    await h.services.invoicing.runOnce();
    const now = await h.repos.invoices.getByChargeKind(r.charge.id, 'invoice');
    expect(now).toMatchObject({
      status: 'validated',
      siatNumber: '2',
      jobId: re.jobId,
      voidedAt: null,
      legalName: 'Nombre Corregido',
      nit: '2000000020',
    });
    expect(h.invoicer.docs.size).toBe(2);
    // The voided document stays in its job (fiscal history).
    expect(
      (await h.repos.invoiceJobs.listForCharge(r.charge.id)).map((j) => [j.seq, j.status, !!j.voidedAt]),
    ).toEqual([
      [0, 'validated', true],
      [1, 'validated', false],
    ]);
  });

  it('a live invoice cannot be re-issued, and the void window is enforced', async () => {
    const { h, r, inv, caseId } = await setup();
    await expect(
      h.services.invoicing.reissue({ chargeId: r.charge.id, caseId, billing: null, boardActor: 'board:t' }),
    ).rejects.toThrow(/void it first/);
    h.clock.advanceHours(24 * 70);
    await expect(
      h.services.invoicing.voidInvoice({ invoiceId: inv.id, reasonCode: 1, caseId, boardActor: 'board:t' }),
    ).rejects.toMatchObject({ code: 'invoice_void_window_closed' });
    expect(h.invoicer.calls.filter((c) => c.op === 'void')).toHaveLength(0);
  });

  it('no MCP tool can void or issue invoices, for any role', () => {
    expect(FORBIDDEN_CAPABILITIES).toEqual(expect.arrayContaining(['invoice:void', 'invoice:issue']));
    for (const t of TOOLS) {
      expect(t.name).not.toMatch(/void|anul|invoice/);
      for (const c of t.capabilities) expect(['invoice:void', 'invoice:issue']).not.toContain(c);
    }
    const holders = (tool: string) => AGENT_ROLES.filter((r) => ROLE_TOOLS[r].includes(tool)).sort();
    expect(holders('set_billing_details')).toEqual(['attention', 'sales', 'web_attention']);
    expect(holders('get_billing_details')).toEqual(['attention', 'sales', 'web_attention']);
  });
});

describe('configuration and redaction', () => {
  const issuerJson = JSON.stringify(TEST_ISSUER);

  it('production refuses the mock provider; enabled requires provider and a valid issuer config', () => {
    const prod = {
      NODE_ENV: 'production',
      STORAGE: 'postgres',
      DATABASE_URL: 'postgres://localhost/x',
      PAYMENT_PROVIDER: 'kaia-pay',
      KAIA_PAY_BASE_URL: 'https://sandbox.example.bo',
      KAIA_PAY_API_KEY: 'pbk_test_REPLACE_ME_xx',
      KAIA_PAY_WEBHOOK_SECRET: 'whsec_REPLACE_ME_xxxxxxxx',
      PRICE_TABLE_FILE: 'x.json',
    };
    expect(() => loadConfig({ ...prod, INVOICING_PROVIDER: 'mock' })).toThrow(/INVOICING_PROVIDER/);
    expect(() => loadConfig({ INVOICING_ENABLED: 'true' })).toThrow(/INVOICING_PROVIDER/);
    expect(() => loadConfig({ INVOICING_ENABLED: 'true', INVOICING_PROVIDER: 'mock' })).toThrow(
      /INVOICE_ISSUER_CONFIG_JSON/,
    );
    expect(() => loadConfig({ INVOICING_PROVIDER: 'http' })).toThrow(/INVOICING_API_KEY/);
    const ok = loadConfig({
      INVOICING_ENABLED: 'true',
      INVOICING_PROVIDER: 'mock',
      INVOICE_ISSUER_CONFIG_JSON: issuerJson,
    });
    expect(ok.INVOICE_EMAIL_DIRECT_SEND).toBe(false);
    expect(ok.INVOICE_REQUIRE_BILLING_IDENTITY).toBe(true);
  });

  it('issuer config errors name fields, never values', () => {
    try {
      loadConfig({
        INVOICING_ENABLED: 'true',
        INVOICING_PROVIDER: 'mock',
        INVOICE_ISSUER_CONFIG_JSON: JSON.stringify({ ...TEST_ISSUER, nit: '12-AB' }),
      });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as Error).message).toContain('nit is invalid');
      expect((e as Error).message).not.toContain('12-AB');
    }
    const bad = issuerConfigFromJson('{"nit": "1000000010", oops');
    expect(bad).toEqual({ ok: false, issues: ['not valid JSON'] });
  });

  it('the API key and buyer data never reach the logs', async () => {
    const lines: string[] = [];
    const log = createLogger({ sink: (l) => lines.push(l) });
    log.info('cfg', {
      INVOICING_API_KEY: 'invk_fixture_secret_value_0001',
      nit: '1000000010',
      legalName: 'Empresa',
    });
    expect(lines.join('\n')).not.toMatch(/invk_fixture|1000000010|Empresa/);
    const h = await createHarness({ invoicing: { emailDirectSend: true } });
    await invoiced(h);
    const all = h.logLines.join('\n');
    expect(all).not.toMatch(/1000000010|Empresa Cliente Ficticia|cliente@example\.com/);
  });
});

describe('review regressions (double issuance and void safety)', () => {
  it('a voided contingency document is never brought back by a later poll', async () => {
    const h = await createHarness({ invoicing: {} });
    h.invoicer.behaviour = 'contingency_then_validated';
    const r = await invoiced(h);
    const inv = (await h.repos.invoices.getByChargeKind(r.charge.id, 'invoice'))!;
    const c = await h.services.crm.openCase({
      leadId: r.leadId,
      category: 'billing',
      summary: 'x',
      createdBy: 'board:t',
    });
    await h.services.invoicing.voidInvoice({
      invoiceId: inv.id,
      reasonCode: 1,
      caseId: c.id,
      boardActor: 'board:t',
    });
    const polls = h.invoicer.calls.filter((x) => x.op === 'status').length;
    h.clock.advanceHours(2);
    await h.services.invoicing.runOnce();
    expect(h.invoicer.calls.filter((x) => x.op === 'status')).toHaveLength(polls);
    expect(await h.repos.invoices.get(inv.id)).toMatchObject({ status: 'voided' });
  });

  it('after an unknown outcome the provider is queried before the draft is rebuilt', async () => {
    const h = await createHarness({ invoicing: {} });
    h.invoicer.failAfterIssue = 1;
    const r = await invoiced(h);
    // The draft could no longer be built (e.g. issuer config lost after a redeploy): the issued document wins.
    h.services.ctx.invoicing!.issuer = null;
    h.clock.advanceMs(60_000);
    await h.services.invoicing.runOnce();
    expect((await h.repos.invoiceJobs.get(r.jobs[0]!.id))?.status).toBe('validated');
    expect(h.invoicer.docs.size).toBe(1);
  });

  it('manual record and invoice-retry respect a worker lease; record after a void is a clear conflict', async () => {
    const h = await createHarness({ invoicing: {} });
    h.invoicer.behaviour = 'down';
    const r = await invoiced(h);
    h.invoicer.behaviour = 'validated';
    h.invoicer.docs.clear();
    h.clock.advanceMs(60_000);
    const now = h.clock.now();
    await h.repos.invoiceJobs.claim(r.jobs[0]!.id, now, new Date(now.getTime() + 120_000), 'w1');
    await expect(
      h.services.accounts.recordInvoice({
        orderId: r.orderId,
        siatNumber: '9',
        cuf: 'ABCDEF123456',
        pdfRef: null,
        boardActor: 'board:t',
      }),
    ).rejects.toThrow(/being issued/);
    await expect(h.services.invoicing.retry(r.jobs[0]!.id, 'board:t')).rejects.toThrow(/holds this job/);

    const h2 = await createHarness({ invoicing: {} });
    const r2 = await invoiced(h2);
    const inv = (await h2.repos.invoices.getByChargeKind(r2.charge.id, 'invoice'))!;
    const c = await h2.services.crm.openCase({
      leadId: r2.leadId,
      category: 'billing',
      summary: 'x',
      createdBy: 'board:t',
    });
    await h2.services.invoicing.voidInvoice({
      invoiceId: inv.id,
      reasonCode: 1,
      caseId: c.id,
      boardActor: 'board:t',
    });
    await expect(
      h2.services.accounts.recordInvoice({
        orderId: r2.orderId,
        siatNumber: '9',
        cuf: 'ABCDEF123456',
        pdfRef: null,
        boardActor: 'board:t',
      }),
    ).rejects.toThrow(/use invoice-reissue/);
  });

  it('the billing identity stays locked once any QR existed (even expired)', async () => {
    const h = await createHarness({ invoicing: {} });
    const r = await quoteAndCharge(h);
    h.clock.advanceHours(25);
    await h.call('sales', 'issue_charge', { quote_id: r.quoteId }); // expires the order and QR
    const x = await h.call('sales', 'set_billing_details', { order_id: r.orderId, anonymous: true });
    expect(x.data.status).toBe('locked_case_opened');
  });
});
