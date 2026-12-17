import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { DiscountAdminError } from '../../src/application/discount-code-service.js';
import {
  DISCOUNT_INVALID_ES,
  DISCOUNT_QUESTION_ES,
  normalizeDiscountCode,
  normalizeTypedDiscountCode,
} from '../../src/domain/discount-code.js';
import {
  discountSplitLines,
  invoiceRequestEmail,
  orderRequestLines,
} from '../../src/domain/invoice-request.js';
import { SIAT_DOCUMENT_TYPES } from '../../src/domain/invoicing.js';
import { AGENT_ROLES, type AgentRole } from '../../src/domain/model.js';
import { createHttpServer, DISCOUNT_ADMIN_ROUTE } from '../../src/http/server.js';
import { AgentTokenAuthenticator } from '../../src/mcp/auth.js';
import { FORBIDDEN_CAPABILITIES } from '../../src/mcp/capabilities.js';
import { ROLE_TOOLS } from '../../src/mcp/roles.js';
import { TOOLS_BY_NAME } from '../../src/mcp/tools.js';
import {
  confirmContact,
  createHarness,
  type Harness,
  kaiaWebhook,
  paidData,
  payQuote,
  verifyContactEmail,
} from '../helpers/harness.js';
import { TEST_BOB_PRICES } from '../helpers/invoicing.js';

/**
 * One-time discount codes (owner request, 16 Dec 2026). Fixture data only: obviously fake codes (TEST1, FAKE2,
 * DEMO123…), the fictitious BOB test prices (Starter Bs 83 per user-month → 3 users × 12 months = Bs 2.988,00) and a
 * fictitious fixed total of Bs 2.400,00. Never a real code or a real price.
 */

const DOMAIN = 'example-customer.test';
/** Fixed final total of the fake codes: Bs 2.400,00 (a multiple of 3 seats: Bs 800,00 each). */
const FIXED = 240_000;
/** TEST_BOB_PRICES Starter, 3 users, 12 months. */
const LIST_3_ANNUAL = 8300 * 3 * 12;
const ADMIN_TOKEN = 'fixture-discount-admin-token-not-a-real-secret-000';

type Result = { ok: boolean; data?: any; error?: any };

const H = (extra: Parameters<typeof createHarness>[0] = {}) =>
  createHarness({ prices: TEST_BOB_PRICES, ...extra });

async function createCode(
  h: Harness,
  code = 'TEST1',
  o: Partial<{ planSku: string; termMonths: number; seats: number; finalAmountMinor: number }> = {},
) {
  return h.services.discountCodes.create({
    code,
    planSku: o.planSku ?? 'ws-starter',
    termMonths: o.termMonths ?? 12,
    seats: o.seats ?? 3,
    finalAmountMinor: o.finalAmountMinor ?? FIXED,
    note: 'fixture',
    actor: 'test-owner',
  });
}

/** One customer conversation (X-Correlation-Id) of a customer-facing role. */
function chatOf(h: Harness, cid: string | null, role: AgentRole = 'sales') {
  let n = 0;
  return (tool: string, args: unknown) =>
    h.executor.execute(h.as(role), tool, args, `dsc-${cid ?? 'none'}-${++n}`, cid) as Promise<Result>;
}

/**
 * Up to right before issue_charge: lead → verified e-mail → quote → terms → invoice choice → contact. The QR is NOT
 * issued (the discount question is asked there).
 */
async function readyQuote(
  h: Harness,
  o: { handle?: string; sku?: string; quantity?: number; termMonths?: number; role?: AgentRole } = {},
) {
  const role = o.role ?? 'sales';
  const lead = await h.call(role, 'upsert_lead', {
    channel: 'email',
    handle: o.handle ?? 'cliente@example.com',
  });
  const leadId = lead.data.lead_id as string;
  await verifyContactEmail(h, leadId, o.handle ?? 'cliente@example.com', role);
  const q = await h.call(role, 'create_quote', {
    lead_id: leadId,
    product_type: 'workspace',
    sku: o.sku ?? 'ws-starter',
    quantity: o.quantity ?? 3,
    term_months: o.termMonths ?? 12,
    facts: { domain: DOMAIN },
  });
  if (!q.ok) throw new Error(JSON.stringify(q.error));
  const orderId = q.data.order_id as string;
  const quoteId = q.data.quote.quote_id as string;
  const acc = await h.call(role, 'accept_quote_terms', {
    order_id: orderId,
    quote_id: quoteId,
    accepted_policies: q.data.quote.policies_to_disclose,
  });
  if (!acc.ok) throw new Error(JSON.stringify(acc.error));
  const b = await h.call(role, 'set_billing_details', {
    order_id: orderId,
    document_type: 'NIT',
    document_number: '1000000010',
    legal_name: 'Empresa Cliente Ficticia S.R.L.',
  });
  if (!b.ok) throw new Error(JSON.stringify(b.error));
  await confirmContact(h, orderId, undefined, role);
  return { leadId, orderId, quoteId, amountMinor: q.data.quote.amount_minor as number };
}

const apply = (h: Harness, quoteId: string, code: string, cid: string | null = null) =>
  chatOf(h, cid)('apply_discount_code', { quote_id: quoteId, code });
const charge = (h: Harness, quoteId: string) => h.call('sales', 'issue_charge', { quote_id: quoteId });
/** The customer answered «no» to «¿Tienes un código de descuento?». */
const decline = (h: Harness, quoteId: string, role: AgentRole = 'sales') =>
  h.call(role, 'decline_discount_code', { quote_id: quoteId });
const codeRow = async (h: Harness, code = 'TEST1') => (await h.repos.discountCodes.getByCode(code))!;
const eventKinds = async (h: Harness, code = 'TEST1') =>
  (await h.repos.discountCodes.listEvents((await codeRow(h, code)).id)).map((e) => e.kind);

async function chargeEvent(h: Harness, quoteId: string, type: string, status: string, id: string) {
  await h.services.paymentEvents.ingest(
    kaiaWebhook({ eventId: id, type, data: await paidData(h, quoteId, { status }), at: h.clock.now() }),
  );
  await h.services.paymentEvents.processPending();
}

// ---------------------------------------------------------------- pure rules

describe('discount codes: pure rules', () => {
  it('normalization: trim + uppercase, alphanumeric 3–64; typed input drops spaces/dashes', () => {
    expect(normalizeDiscountCode('  test1 ')).toBe('TEST1');
    expect(normalizeDiscountCode('DEMO-123')).toBeNull();
    expect(normalizeDiscountCode('AB')).toBeNull();
    expect(normalizeDiscountCode('Ñ123')).toBeNull();
    expect(normalizeDiscountCode('A'.repeat(64))).toBe('A'.repeat(64));
    expect(normalizeDiscountCode('A'.repeat(65))).toBeNull();
    expect(normalizeTypedDiscountCode('demo-123')).toBe('DEMO123');
    expect(normalizeTypedDiscountCode(' d e m o 1 2 3 ')).toBe('DEMO123');
    expect(normalizeTypedDiscountCode('fake.2')).toBe('FAKE2');
    expect(normalizeTypedDiscountCode('<script>')).toBeNull();
  });

  it('invoice lines: a discounted quote reconciles against its original total; the line carries the charged amount', () => {
    const codes = { 'workspace/ws-starter': 'GWS-START-ANUAL' };
    const quote = {
      productType: 'workspace',
      sku: 'ws-starter',
      quantity: 3,
      termMonths: 12,
      billableUnits: 36,
      listUnitPriceMinor: 8300,
      listCurrency: 'BOB',
      fx: null,
      amountMinor: FIXED,
      currency: 'BOB',
      originalAmountMinor: LIST_3_ANNUAL,
    };
    expect(orderRequestLines({ codes, quote, charge: { amountMinor: FIXED, currency: 'BOB' } })).toEqual({
      ok: true,
      lines: [{ productCode: 'GWS-START-ANUAL', quantity: 3, unitPriceMinor: 80_000, subtotalMinor: FIXED }],
      totalMinor: FIXED,
    });
    // Without the original total the list price does not explain the charge: still refused.
    expect(
      orderRequestLines({
        codes,
        quote: { ...quote, originalAmountMinor: null },
        charge: { amountMinor: FIXED, currency: 'BOB' },
      }),
    ).toEqual({ ok: false, reason: 'amount_mismatch' });
    // A charge that differs from the (discounted) quote is refused.
    expect(
      orderRequestLines({ codes, quote, charge: { amountMinor: LIST_3_ANNUAL, currency: 'BOB' } }),
    ).toEqual({ ok: false, reason: 'amount_mismatch' });
  });
});

// ---------------------------------------------------------------- end to end

describe('discount codes: invoice lines for a total that does not split by the seats', () => {
  const codes = { 'workspace/ws-starter': 'GWS-START-ANUAL' };
  const quote = {
    productType: 'workspace',
    sku: 'ws-starter',
    quantity: 3,
    termMonths: 12,
    billableUnits: 36,
    listUnitPriceMinor: 8300,
    listCurrency: 'BOB',
    fx: null,
    amountMinor: 100_000,
    currency: 'BOB',
    originalAmountMinor: LIST_3_ANNUAL,
  };

  it('discounted, not divisible: two lines, same code, q − r at base and r at base + 1 centavo', () => {
    expect(orderRequestLines({ codes, quote, charge: { amountMinor: 100_000, currency: 'BOB' } })).toEqual({
      ok: true,
      lines: [
        { productCode: 'GWS-START-ANUAL', quantity: 2, unitPriceMinor: 33_333, subtotalMinor: 66_666 },
        { productCode: 'GWS-START-ANUAL', quantity: 1, unitPriceMinor: 33_334, subtotalMinor: 33_334 },
      ],
      totalMinor: 100_000,
    });
    // Remainder 2 of 3: one unit at base, two at base + 1.
    expect(discountSplitLines('X-CODE', 3, 100_001)).toEqual({
      ok: true,
      lines: [
        { productCode: 'X-CODE', quantity: 1, unitPriceMinor: 33_333, subtotalMinor: 33_333 },
        { productCode: 'X-CODE', quantity: 2, unitPriceMinor: 33_334, subtotalMinor: 66_668 },
      ],
      totalMinor: 100_001,
    });
    // Property: for many totals and seat counts the lines always add up exactly.
    for (const q of [1, 2, 3, 7, 13, 50])
      for (const total of [q, q + 1, 99_999, 100_000, 123_457, 2_999_999]) {
        const r = discountSplitLines('X-CODE', q, total);
        expect(r.ok).toBe(true);
        if (!r.ok) continue;
        expect(r.lines.length).toBe(total % q === 0 ? 1 : 2);
        expect(r.lines.reduce((n, l) => n + l.quantity, 0)).toBe(q);
        expect(r.lines.reduce((n, l) => n + l.subtotalMinor, 0)).toBe(total);
        for (const l of r.lines) expect(l.subtotalMinor).toBe(l.unitPriceMinor * l.quantity);
      }
    // Less than 1 centavo per seat cannot be invoiced.
    expect(discountSplitLines('X-CODE', 3, 2)).toEqual({ ok: false, reason: 'amount_mismatch' });
  });

  it('discounted and divisible: one line as before; no discount and not divisible: still amount_mismatch', () => {
    const one = orderRequestLines({
      codes,
      quote: { ...quote, amountMinor: FIXED },
      charge: { amountMinor: FIXED, currency: 'BOB' },
    });
    expect(one.ok && one.lines).toHaveLength(1);
    // Without a discount code (BOB list price that does not split by the seats): unchanged refusal.
    expect(
      orderRequestLines({
        codes,
        quote: {
          ...quote,
          listUnitPriceMinor: 100_000,
          billableUnits: 1,
          amountMinor: 100_000,
          originalAmountMinor: null,
        },
        charge: { amountMinor: 100_000, currency: 'BOB' },
      }),
    ).toEqual({ ok: false, reason: 'amount_mismatch' });
    expect(
      orderRequestLines({
        codes,
        quote: {
          ...quote,
          listUnitPriceMinor: 100_000,
          billableUnits: 1,
          amountMinor: 100_000,
          originalAmountMinor: undefined,
        },
        charge: { amountMinor: 100_000, currency: 'BOB' },
      }),
    ).toEqual({ ok: false, reason: 'amount_mismatch' });
  });

  it('the request e-mail (and its REENVÍO) renders both items and the exact total', () => {
    const r = orderRequestLines({ codes, quote, charge: { amountMinor: 100_000, currency: 'BOB' } });
    if (!r.ok) throw new Error(r.reason);
    const req = {
      reference: 'OT-FAC-7K3Q9X',
      lines: r.lines,
      totalMinor: r.totalMinor,
      buyer: {
        documentType: SIAT_DOCUMENT_TYPES.NIT,
        documentNumber: '1000000010',
        complement: null,
        legalName: 'Empresa Cliente Ficticia S.R.L.',
      },
      customerEmail: null,
      signature: 'Olivera Tech',
    };
    for (const resend of [false, true]) {
      const { text } = invoiceRequestEmail(req, { resend });
      expect(text).toContain(
        'Ítem 1\nCódigo de producto: GWS-START-ANUAL\nCantidad: 2\nPrecio unitario: Bs 333,33\nSubtotal: Bs 666,66\n\n' +
          'Ítem 2\nCódigo de producto: GWS-START-ANUAL\nCantidad: 1\nPrecio unitario: Bs 333,34\nSubtotal: Bs 333,34\n\n' +
          'Total factura: Bs 1.000,00',
      );
    }
  });
});

describe('discount codes: end to end through the payment webhook', () => {
  it('a fixed total that does not split by the seats (3 users, Bs 1000.00): QR 1000.00 → paid → used → invoice with 2 lines', async () => {
    const h = await H({ invoicing: {} });
    const created = await createCode(h, 'ODD1000', { finalAmountMinor: 100_000 });
    expect(created).toMatchObject({ final_total_bs: '1000.00', status: 'active' });
    const a = await readyQuote(h);
    const applied = await apply(h, a.quoteId, 'odd1000');
    expect(applied.data).toMatchObject({
      discounted_total_bs: '1000.00',
      customer_message:
        'Listo, apliqué tu código. El total queda en Bs 1000.00 (antes Bs 2988.00), IVA incluido.',
    });
    const qr = await charge(h, a.quoteId);
    expect(qr.data.charge.amount_minor).toBe(100_000);
    expect(h.provider.calls.at(-1)?.amountMinor).toBe(100_000);
    await payQuote(h, a.quoteId);
    expect(await codeRow(h, 'ODD1000')).toMatchObject({ status: 'used', usedOrderId: a.orderId });
    const ledger = await h.repos.ledgerReader.listPaymentsForOrder(a.orderId);
    expect(ledger.map((e) => e.amountMinor)).toEqual([100_000]);
    await h.services.invoicing.runOnce();
    const sub = h.invoicer.submissions.at(-1)!;
    expect(sub.kind).toBe('request');
    expect(sub.text).toContain(
      'Ítem 1\nCódigo de producto: GWS-START-ANUAL\nCantidad: 2\nPrecio unitario: Bs 333,33\nSubtotal: Bs 666,66',
    );
    expect(sub.text).toContain(
      'Ítem 2\nCódigo de producto: GWS-START-ANUAL\nCantidad: 1\nPrecio unitario: Bs 333,34\nSubtotal: Bs 333,34',
    );
    expect(sub.text).toContain('Total factura: Bs 1.000,00');
    const charged = (await h.repos.charges.getByQuote(a.quoteId))!;
    const job = (await h.repos.invoiceJobs.listForCharge(charged.id)).at(-1)!;
    expect(job.status).toBe('sent_to_provider');
    expect((await h.repos.boardTasks.listOpen()).filter((t) => t.kind === 'invoice_due')).toHaveLength(0);
    // REENVÍO (board) carries the same two lines and total.
    await h.services.invoicing.resend(job.id, 'board:test');
    const again = h.invoicer.submissions.at(-1)!;
    expect(again.kind).toBe('resend');
    expect(again.text).toContain('Cantidad: 1\nPrecio unitario: Bs 333,34');
    expect(again.text).toContain('Total factura: Bs 1.000,00');
  });

  it('verify → quote Starter annual 3 → apply → QR at the fixed price → paid → used; invoice and ledger at the charged amount; reseller order unchanged', async () => {
    const h = await H({ invoicing: {}, rc: { balanceMinor: 1_000_000 } });
    await createCode(h, 'TEST1');
    const cid = 'conv_fixture_discount_e2e_01';
    const chat = chatOf(h, cid, 'web_attention');
    const lead = await chat('upsert_lead', { channel: 'web_chat' });
    const leadId = lead.data.lead_id as string;
    await verifyContactEmail(h, leadId, 'cliente@example.com', 'web_attention', cid);
    const q = await chat('create_quote', {
      lead_id: leadId,
      product_type: 'workspace',
      sku: 'ws-starter',
      quantity: 3,
      term_months: 12,
      facts: { domain: DOMAIN },
    });
    expect(q.ok).toBe(true);
    expect(q.data.quote.amount_minor).toBe(LIST_3_ANNUAL);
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
    expect(
      (
        await chat('set_billing_details', {
          order_id: orderId,
          document_type: 'NIT',
          document_number: '1000000010',
          legal_name: 'Empresa Cliente Ficticia S.R.L.',
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await chat('set_contact_details', {
          order_id: orderId,
          contact_email: 'cliente@example.com',
          customer_confirmed: true,
        })
      ).ok,
    ).toBe(true);

    // «¿Tienes un código de descuento?» → the customer types it (lowercase, with a dash).
    const applied = await chat('apply_discount_code', { quote_id: quoteId, code: 'test-1' });
    expect(applied.ok).toBe(true);
    expect(applied.data).toMatchObject({
      applied: true,
      already_applied: false,
      original_total_bs: '2988.00',
      discounted_total_bs: '2400.00',
      amount_minor: FIXED,
      customer_message:
        'Listo, apliqué tu código. El total queda en Bs 2400.00 (antes Bs 2988.00), IVA incluido.',
    });
    expect(JSON.stringify(applied.data)).not.toMatch(/TEST-?1/i);
    expect((await codeRow(h)).status).toBe('reserved');

    // The QR charges the fixed price; the views show it (and the original total).
    const qr = await chat('issue_charge', { quote_id: quoteId });
    expect(qr.ok).toBe(true);
    expect(qr.data.charge.amount_minor).toBe(FIXED);
    expect(h.provider.calls.at(-1)?.amountMinor).toBe(FIXED);
    const status = await chat('get_order_status', { order_id: orderId });
    expect(status.data.quote).toMatchObject({
      amount_minor: FIXED,
      display: 'Bs 2400.00',
      discount_applied: true,
      original_amount_minor: LIST_3_ANNUAL,
    });
    expect(status.data.charge.amount_minor).toBe(FIXED);

    // Signed paid webhook (amount = the discounted charge) → paid, code used by this order.
    await payQuote(h, quoteId);
    await h.services.rc?.flush();
    const code = await codeRow(h);
    expect(code).toMatchObject({ status: 'used', usedOrderId: orderId, reservedOrderId: null });
    expect(await eventKinds(h)).toEqual(['created', 'reserved', 'used']);

    // Ledger = real revenue; invoice = the charged amount (3 users × Bs 800,00).
    const ledger = await h.repos.ledgerReader.list({});
    expect(ledger.filter((e) => e.kind === 'payment_received').map((e) => e.amountMinor)).toEqual([FIXED]);
    await h.services.invoicing.runOnce();
    const sub = h.invoicer.submissions.at(-1)!;
    expect(sub.text).toContain(
      'Código de producto: GWS-START-ANUAL\nCantidad: 3\nPrecio unitario: Bs 800,00',
    );
    expect(sub.text).toContain('Total factura: Bs 2.400,00');
    expect((await h.repos.boardTasks.listOpen()).filter((t) => t.kind === 'invoice_due')).toHaveLength(0);

    // The reseller provider order keeps the plan, seats and term (its cost is not ours to change).
    const activated = await h.repos.orders.get(orderId);
    expect(activated?.state).toBe('active');
    expect(h.rcClient?.calls).toHaveLength(1);
    expect(h.rcClient?.calls[0]).toMatchObject({ seats: 3, months: 12, planId: 'plan-fx-1', domain: DOMAIN });

    // The code value never reaches logs, audit rows or board tasks.
    expect(h.logLines.join('\n')).not.toMatch(/TEST-?1/i);
    expect(JSON.stringify(h.memory?.auditRecords)).not.toMatch(/TEST1/);
    expect(JSON.stringify(await h.repos.boardTasks.listOpen())).not.toMatch(/TEST1/);
  });
});

// ---------------------------------------------------------------- validation

describe('discount codes: validation against the purchase', () => {
  it('wrong seats, wrong plan → discount_code_does_not_match_purchase with applies_to and the copy', async () => {
    const h = await H({ rules: { caps: { maxQuantity: 50, maxAmountMinor: 1_000_000 } } });
    await createCode(h, 'TEST1');
    const seats = await readyQuote(h, { quantity: 2 });
    const r1 = await apply(h, seats.quoteId, 'TEST1');
    expect(r1.ok).toBe(false);
    expect(r1.error.code).toBe('discount_code_does_not_match_purchase');
    expect(r1.error.details.applies_to).toEqual({
      product_type: 'workspace',
      plan: 'ws-starter',
      term_months: 12,
      seats: 3,
    });
    expect(r1.error.details.customer_message).toBe(
      'Ese código es válido solo para Google Workspace Starter anual de 3 usuarios.',
    );
    const plan = await readyQuote(h, { sku: 'ws-standard', handle: 'otra@example.com' });
    expect((await apply(h, plan.quoteId, 'TEST1')).error.code).toBe('discount_code_does_not_match_purchase');
    // Nothing reserved, quotes untouched.
    expect((await codeRow(h)).status).toBe('active');
    expect((await h.repos.quotes.get(seats.quoteId))?.discountCodeId ?? null).toBeNull();
  });

  it('wrong term (monthly quote) → discount_code_does_not_match_purchase', async () => {
    // Example price table (monthly plan priced) with the monthly plan sold.
    const h = await createHarness({ workspaceMonthly: true });
    await createCode(h, 'TEST1', { finalAmountMinor: 3 });
    const q = await readyQuote(h, { termMonths: 1 });
    const r = await apply(h, q.quoteId, 'TEST1');
    expect(r.error.code).toBe('discount_code_does_not_match_purchase');
    expect(r.error.details.applies_to.term_months).toBe(12);
  });

  it('unknown, malformed and disabled codes answer exactly the same (no enumeration)', async () => {
    const h = await H();
    await createCode(h, 'FAKE2');
    await h.services.discountCodes.disable('FAKE2', { force: false, actor: 'test-owner' });
    const q = await readyQuote(h);
    const answers = [
      await apply(h, q.quoteId, 'NOPE99'),
      await apply(h, q.quoteId, '!!'),
      await apply(h, q.quoteId, 'FAKE2'),
    ];
    for (const a of answers) {
      expect(a.ok).toBe(false);
      expect(a.error.code).toBe('discount_code_invalid');
      expect(a.error.details.customer_message).toBe(DISCOUNT_INVALID_ES);
    }
    expect(new Set(answers.map((a) => JSON.stringify(a.error))).size).toBe(1);
  });

  it('a used code cannot be reused (single use)', async () => {
    const h = await H();
    await createCode(h, 'TEST1');
    const a = await readyQuote(h);
    expect((await apply(h, a.quoteId, 'TEST1')).ok).toBe(true);
    expect((await charge(h, a.quoteId)).ok).toBe(true);
    await payQuote(h, a.quoteId);
    expect((await codeRow(h)).status).toBe('used');
    const b = await readyQuote(h, { handle: 'segunda@example.com' });
    const r = await apply(h, b.quoteId, 'TEST1');
    expect(r.error.code).toBe('discount_code_used');
    expect(r.error.details.customer_message).toContain('ya fue usado');
  });

  it('reserved for order A → refused for order B (another customer); A keeps it', async () => {
    const h = await H();
    await createCode(h, 'TEST1');
    const a = await readyQuote(h);
    const b = await readyQuote(h, { handle: 'segunda@example.com' });
    expect((await apply(h, a.quoteId, 'TEST1')).ok).toBe(true);
    expect((await apply(h, b.quoteId, 'TEST1')).error.code).toBe('discount_code_used');
    expect((await codeRow(h)).reservedOrderId).toBe(a.orderId);
    expect((await h.repos.quotes.get(b.quoteId))?.amountMinor).toBe(LIST_3_ANNUAL);
  });

  it('re-applying the same code to the same order is idempotent (also after the QR)', async () => {
    const h = await H();
    await createCode(h, 'TEST1');
    const a = await readyQuote(h);
    expect((await apply(h, a.quoteId, 'TEST1')).data.already_applied).toBe(false);
    const again = await apply(h, a.quoteId, 'test1');
    expect(again.ok).toBe(true);
    expect(again.data).toMatchObject({ already_applied: true, amount_minor: FIXED });
    expect((await charge(h, a.quoteId)).data.charge.amount_minor).toBe(FIXED);
    expect((await apply(h, a.quoteId, 'TEST1')).data.already_applied).toBe(true);
    expect(await eventKinds(h)).toEqual(['created', 'reserved']);
  });

  it('after the QR: discount_code_charge_already_issued (the code must be applied before the QR)', async () => {
    const h = await H();
    await createCode(h, 'TEST1');
    const a = await readyQuote(h);
    expect((await decline(h, a.quoteId)).ok).toBe(true);
    expect((await charge(h, a.quoteId)).ok).toBe(true);
    const r = await apply(h, a.quoteId, 'TEST1');
    expect(r.error.code).toBe('discount_code_charge_already_issued');
    expect(r.error.details.customer_message).toContain('antes de generar el QR');
    expect((await codeRow(h)).status).toBe('active');
    // An expired quote is refused too (create a new quote first).
    const b = await readyQuote(h, { handle: 'segunda@example.com' });
    h.clock.advanceHours(25);
    expect((await apply(h, b.quoteId, 'TEST1')).error.code).toBe('quote_expired');
  });

  it('a code that does not lower the total is not applied (the question is settled: the QR follows)', async () => {
    const h = await H();
    await createCode(h, 'DEMO123', { finalAmountMinor: LIST_3_ANNUAL + 3 });
    const a = await readyQuote(h);
    const r = await apply(h, a.quoteId, 'DEMO123');
    expect(r.error.code).toBe('discount_code_no_saving');
    expect(r.error.details.discount_step).toBe('declined');
    expect((await codeRow(h, 'DEMO123')).status).toBe('active');
    expect((await charge(h, a.quoteId)).data.charge.amount_minor).toBe(LIST_3_ANNUAL);
  });

  it('rate limit: after 5 failed attempts even a valid code is refused (order, lead and conversation)', async () => {
    const h = await H();
    await createCode(h, 'TEST1');
    const a = await readyQuote(h);
    for (let i = 0; i < 5; i++)
      expect((await apply(h, a.quoteId, `NOPE${i}0`, 'conv_fixture_rl_01')).error.code).toBe(
        'discount_code_invalid',
      );
    const limited = await apply(h, a.quoteId, 'TEST1', 'conv_fixture_rl_01');
    expect(limited.error.code).toBe('discount_code_rate_limited');
    expect(limited.error.details.customer_message).toContain('demasiados intentos');
    // No more codes can be tried: the question is settled, the QR follows at the quote total.
    expect(limited.error.details.discount_step).toBe('declined');
    expect((await charge(h, a.quoteId)).data.charge.amount_minor).toBe(LIST_3_ANNUAL);
    // A new quote of the same customer in the same conversation is still braked (conversation + lead).
    const h2 = await H();
    await createCode(h2, 'TEST1');
    const x = await readyQuote(h2);
    for (let i = 0; i < 5; i++) await apply(h2, x.quoteId, `NOPE${i}0`, 'conv_fixture_rl_02');
    const y = await readyQuote(h2);
    expect((await apply(h2, y.quoteId, 'TEST1', 'conv_fixture_rl_02')).error.code).toBe(
      'discount_code_rate_limited',
    );
    // The rejected events never store the attempted value.
    expect(JSON.stringify(h.memory?.snapshot().discountCodeEvents)).not.toMatch(/NOPE/);
  });
});

// ---------------------------------------------------------------- the question before the QR (17 Dec 2026)

describe('discount codes: the question is settled before the QR (discount_step_required)', () => {
  it('set_contact_details leads to the question, not to issue_charge; issue_charge refuses with the exact question and no charge', async () => {
    const h = await H();
    const a = await readyQuote(h);
    // Re-confirming the contact (allowed before the QR) shows the next_step the agent got after the contact step.
    const contact = await h.call('sales', 'set_contact_details', {
      order_id: a.orderId,
      contact_email: 'cliente@example.com',
      customer_confirmed: true,
    });
    expect(contact.data.discount_step).toBe('pending');
    expect(contact.data.next_step).toContain(`"${DISCOUNT_QUESTION_ES}"`);
    expect(contact.data.next_step).toContain('WAIT');
    expect(contact.data.next_step).toContain('decline_discount_code');
    expect(contact.data.next_step).not.toMatch(/^Call issue_charge/);

    const refused = await charge(h, a.quoteId);
    expect(refused.ok).toBe(false);
    expect(refused.error.code).toBe('discount_step_required');
    expect(refused.error.details.customer_message).toBe('¿Tienes un código de descuento?');
    expect(refused.error.details.customer_message).toBe(DISCOUNT_QUESTION_ES);
    expect(refused.error.details).toMatchObject({ charged: false, discount_step: 'pending' });
    expect(refused.error.details.next_step).toContain('word for word');
    expect(refused.error.details.next_step).toContain('WAIT');
    expect(refused.error.details.next_step).toContain(`decline_discount_code (quote_id ${a.quoteId})`);
    expect(refused.error.details.next_step).toContain('apply_discount_code');
    // Nothing was created and nothing reached the payment provider (not even the limits read).
    expect(await h.repos.charges.getByQuote(a.quoteId)).toBeNull();
    expect(h.provider.calls).toHaveLength(0);
    expect((await h.repos.orders.get(a.orderId))?.state).toBe('quoted');
  });

  it('no code: decline_discount_code (idempotent) → QR at the quote total → signed paid webhook → paid', async () => {
    const h = await H();
    const a = await readyQuote(h);
    const d = await decline(h, a.quoteId);
    expect(d.ok).toBe(true);
    expect(d.data).toMatchObject({
      declined: true,
      quote_id: a.quoteId,
      amount_minor: LIST_3_ANNUAL,
      discount_step: 'declined',
    });
    expect(d.data.next_step).toContain('issue_charge');
    const at = (await h.repos.quotes.get(a.quoteId))?.discountStepDoneAt;
    expect(at).toBeInstanceOf(Date);
    h.clock.advanceHours(1);
    const again = await decline(h, a.quoteId);
    expect(again.data).toMatchObject({ declined: true, discount_step: 'declined' });
    expect((await h.repos.quotes.get(a.quoteId))?.discountStepDoneAt).toEqual(at);

    const qr = await charge(h, a.quoteId);
    expect(qr.ok).toBe(true);
    expect(qr.data).toMatchObject({ status: 'charge_issued', reused: false });
    expect(qr.data.charge.amount_minor).toBe(LIST_3_ANNUAL);
    // Re-issuing the same QR stays idempotent.
    const reused = await charge(h, a.quoteId);
    expect(reused.data).toMatchObject({ status: 'charge_issued', reused: true });
    expect(reused.data.charge.charge_id).toBe(qr.data.charge.charge_id);
    // After the QR decline just answers ok (nothing changes).
    expect((await decline(h, a.quoteId)).data).toMatchObject({ declined: false, charge_exists: true });

    await payQuote(h, a.quoteId);
    const status = await h.call('sales', 'get_order_status', { order_id: a.orderId });
    expect(status.data.paid).toBe(true);
    expect(h.provider.calls.at(-1)?.amountMinor).toBe(LIST_3_ANNUAL);
  });

  it('with a code: apply_discount_code settles the question, the QR charges the discounted total without decline → paid → used', async () => {
    const h = await H();
    await createCode(h, 'FAKE1');
    const a = await readyQuote(h);
    const applied = await apply(h, a.quoteId, 'fake1');
    expect(applied.data).toMatchObject({ applied: true, discount_step: 'applied' });
    expect((await h.repos.quotes.get(a.quoteId))?.discountStepDoneAt).toBeInstanceOf(Date);
    // decline after a code keeps the code (that is remove_discount_code).
    const d = await decline(h, a.quoteId);
    expect(d.data).toMatchObject({ declined: false, discount_step: 'applied', amount_minor: FIXED });
    expect((await codeRow(h, 'FAKE1')).status).toBe('reserved');

    const qr = await charge(h, a.quoteId);
    expect(qr.ok).toBe(true);
    expect(qr.data.charge.amount_minor).toBe(FIXED);
    await payQuote(h, a.quoteId);
    expect((await codeRow(h, 'FAKE1')).status).toBe('used');
    expect((await h.call('sales', 'get_order_status', { order_id: a.orderId })).data.paid).toBe(true);
  });

  it('remove_discount_code settles the question (with or without a code on the quote)', async () => {
    const h = await H();
    await createCode(h, 'DEMO123');
    const a = await readyQuote(h);
    expect((await apply(h, a.quoteId, 'DEMO123')).ok).toBe(true);
    const removed = await h.call('sales', 'remove_discount_code', { quote_id: a.quoteId });
    expect(removed.data).toMatchObject({ removed: true, discount_step: 'declined' });
    expect((await charge(h, a.quoteId)).data.charge.amount_minor).toBe(LIST_3_ANNUAL);

    const b = await readyQuote(h, { handle: 'segunda@example.com' });
    const none = await h.call('sales', 'remove_discount_code', { quote_id: b.quoteId });
    expect(none.data).toMatchObject({ removed: false, discount_step: 'declined' });
    expect((await charge(h, b.quoteId)).ok).toBe(true);
  });

  it('a failed code does not settle the question: its next_step leads to decline_discount_code', async () => {
    const h = await H();
    const a = await readyQuote(h);
    const r = await apply(h, a.quoteId, 'FAKE2');
    expect(r.error.code).toBe('discount_code_invalid');
    expect(r.error.details.next_step).toContain('decline_discount_code');
    expect((await charge(h, a.quoteId)).error.code).toBe('discount_step_required');
    expect((await decline(h, a.quoteId)).ok).toBe(true);
    expect((await charge(h, a.quoteId)).ok).toBe(true);
  });

  it('earlier pre-QR errors keep priority (terms, contact); the question is the last check', async () => {
    const h = await H();
    const lead = await h.call('sales', 'upsert_lead', { channel: 'email', handle: 'cliente@example.com' });
    const leadId = lead.data.lead_id as string;
    await verifyContactEmail(h, leadId, 'cliente@example.com');
    const q = await h.call('sales', 'create_quote', {
      lead_id: leadId,
      product_type: 'workspace',
      sku: 'ws-starter',
      quantity: 3,
      term_months: 12,
      facts: { domain: DOMAIN },
    });
    const orderId = q.data.order_id as string;
    const quoteId = q.data.quote.quote_id as string;
    // create_quote's next_step already names the question before the QR.
    expect(q.data.next_step).toContain(DISCOUNT_QUESTION_ES);
    expect((await charge(h, quoteId)).error.code).toBe('terms_not_accepted');
    await h.call('sales', 'accept_quote_terms', {
      order_id: orderId,
      quote_id: quoteId,
      accepted_policies: q.data.quote.policies_to_disclose,
    });
    await h.call('sales', 'set_billing_details', { order_id: orderId, invoice_requested: false });
    expect((await charge(h, quoteId)).error.code).toBe('datos_contacto_faltantes');
    await confirmContact(h, orderId);
    expect((await charge(h, quoteId)).error.code).toBe('discount_step_required');
    expect(h.provider.calls).toHaveLength(0);
  });

  it('a quote that already has a charge row is not gated (QR issued before the gate, or a retry after a rejection)', async () => {
    const h = await H();
    const a = await readyQuote(h);
    // Issued without the agent gate (as the portal does, or before this change was deployed).
    const first = await h.services.charges.issueCharge(a.quoteId);
    expect(first.status).toBe('charge_issued');
    expect((await h.repos.quotes.get(a.quoteId))?.discountStepDoneAt ?? null).toBeNull();
    const again = await charge(h, a.quoteId);
    expect(again.ok).toBe(true);
    expect(again.data.reused).toBe(true);
  });

  it('decline_discount_code: held exactly by the roles that issue QRs; quote id only; refuses a replaced quote', async () => {
    expect(AGENT_ROLES.filter((r) => ROLE_TOOLS[r].includes('decline_discount_code')).sort()).toEqual(
      AGENT_ROLES.filter((r) => ROLE_TOOLS[r].includes('issue_charge')).sort(),
    );
    const def = TOOLS_BY_NAME.get('decline_discount_code')!;
    expect(def.capabilities).toEqual(['discount:apply']);
    expect(Object.keys(def.input.shape)).toEqual(['quote_id']);
    expect(def.description).toContain(DISCOUNT_QUESTION_ES);
    expect(TOOLS_BY_NAME.get('issue_charge')!.description).toContain('discount_step_required');

    const h = await H();
    expect((await decline(h, 'quo_x1', 'attention')).error.code).toBe('forbidden');
    const a = await readyQuote(h, { role: 'web_attention' });
    expect((await decline(h, a.quoteId, 'web_attention')).data.declined).toBe(true);
    expect((await decline(h, 'quo_missing1')).error.code).toBe('not_found');
  });
});

// ---------------------------------------------------------------- release paths

describe('discount codes: reservation release', () => {
  it('a quote that lapses without a QR: the sweep releases the code, another order can use it', async () => {
    const h = await H();
    await createCode(h, 'TEST1');
    const a = await readyQuote(h);
    expect((await apply(h, a.quoteId, 'TEST1')).ok).toBe(true);
    h.clock.advanceHours(25);
    expect(await h.services.discountCodes.sweep()).toEqual({ released: 1, used: 0 });
    expect((await codeRow(h)).status).toBe('active');
    expect((await h.repos.quotes.get(a.quoteId))?.amountMinor).toBe(LIST_3_ANNUAL);
    const b = await readyQuote(h, { handle: 'segunda@example.com' });
    expect((await apply(h, b.quoteId, 'TEST1')).ok).toBe(true);
    expect((await codeRow(h)).reservedOrderId).toBe(b.orderId);
  });

  it('a stale reservation is also released lazily when another order applies the code', async () => {
    const h = await H();
    await createCode(h, 'TEST1');
    const a = await readyQuote(h);
    expect((await apply(h, a.quoteId, 'TEST1')).ok).toBe(true);
    h.clock.advanceHours(25);
    const b = await readyQuote(h, { handle: 'segunda@example.com' });
    expect((await apply(h, b.quoteId, 'TEST1')).ok).toBe(true);
    const events = await h.repos.discountCodes.listEvents((await codeRow(h)).id);
    expect(events.map((e) => [e.kind, e.reason])).toEqual([
      ['created', null],
      ['reserved', null],
      ['released', 'quote_expired'],
      ['reserved', null],
    ]);
  });

  it('QR expired (charge.expired) → order expired → code active again, usable by another order', async () => {
    const h = await H();
    await createCode(h, 'TEST1');
    const a = await readyQuote(h);
    expect((await apply(h, a.quoteId, 'TEST1')).ok).toBe(true);
    expect((await charge(h, a.quoteId)).ok).toBe(true);
    await chargeEvent(h, a.quoteId, 'charge.expired', 'expired', 'evt_dsc_exp_1');
    expect((await h.repos.orders.get(a.orderId))?.state).toBe('expired');
    expect((await codeRow(h)).status).toBe('active');
    // The charged quote keeps the amount it was charged at (a late payment must still match).
    expect((await h.repos.quotes.get(a.quoteId))?.amountMinor).toBe(FIXED);
    const b = await readyQuote(h, { handle: 'segunda@example.com' });
    expect((await apply(h, b.quoteId, 'TEST1')).ok).toBe(true);
  });

  it('charge failure (charge.failed) and cancellation release the code', async () => {
    const h = await H();
    await createCode(h, 'TEST1');
    await createCode(h, 'FAKE2');
    const a = await readyQuote(h);
    expect((await apply(h, a.quoteId, 'TEST1')).ok).toBe(true);
    expect((await charge(h, a.quoteId)).ok).toBe(true);
    await chargeEvent(h, a.quoteId, 'charge.failed', 'failed', 'evt_dsc_fail_1');
    expect((await h.repos.orders.get(a.orderId))?.holdReason).toBe('charge_failed');
    expect((await codeRow(h)).status).toBe('active');
    const b = await readyQuote(h, { handle: 'segunda@example.com' });
    expect((await apply(h, b.quoteId, 'FAKE2')).ok).toBe(true);
    expect((await charge(h, b.quoteId)).ok).toBe(true);
    await chargeEvent(h, b.quoteId, 'charge.cancelled', 'cancelled', 'evt_dsc_cancel_1');
    expect((await codeRow(h, 'FAKE2')).status).toBe('active');
  });

  it('a new quote of the SAME customer (no QR on the old one) takes the code over; the old quote is restored', async () => {
    const h = await H();
    await createCode(h, 'TEST1');
    const a = await readyQuote(h);
    expect((await apply(h, a.quoteId, 'TEST1')).ok).toBe(true);
    const b = await readyQuote(h);
    expect((await apply(h, b.quoteId, 'TEST1')).ok).toBe(true);
    expect((await codeRow(h)).reservedOrderId).toBe(b.orderId);
    const old = await h.repos.quotes.get(a.quoteId);
    expect(old).toMatchObject({ amountMinor: LIST_3_ANNUAL, discountCodeId: null });
  });

  it('remove_discount_code before the QR restores the total and frees the code', async () => {
    const h = await H();
    await createCode(h, 'TEST1');
    const a = await readyQuote(h);
    expect((await apply(h, a.quoteId, 'TEST1')).ok).toBe(true);
    const r = await h.call('sales', 'remove_discount_code', { quote_id: a.quoteId });
    expect(r.data).toMatchObject({ removed: true, amount_minor: LIST_3_ANNUAL });
    expect((await codeRow(h)).status).toBe('active');
    expect((await charge(h, a.quoteId)).data.charge.amount_minor).toBe(LIST_3_ANNUAL);
    expect((await h.call('sales', 'remove_discount_code', { quote_id: a.quoteId })).data.removed).toBe(false);
  });

  it('late payment after the release: re-claimed while still active; taken by another order → audit + review, payment kept', async () => {
    const h = await H();
    await createCode(h, 'TEST1');
    const a = await readyQuote(h);
    expect((await apply(h, a.quoteId, 'TEST1')).ok).toBe(true);
    expect((await charge(h, a.quoteId)).ok).toBe(true);
    await chargeEvent(h, a.quoteId, 'charge.expired', 'expired', 'evt_dsc_exp_2');
    expect((await codeRow(h)).status).toBe('active');
    await payQuote(h, a.quoteId, { status: 'paid_late', late: true });
    expect(await codeRow(h)).toMatchObject({ status: 'used', usedOrderId: a.orderId });
    const used = (await h.repos.discountCodes.listEvents((await codeRow(h)).id)).at(-1);
    expect(used).toMatchObject({ kind: 'used', reason: 'reclaimed_after_release' });

    // Conflict: released, then reserved by another customer, then the late payment arrives.
    await createCode(h, 'FAKE2');
    const c = await readyQuote(h, { handle: 'tercera@example.com' });
    expect((await apply(h, c.quoteId, 'FAKE2')).ok).toBe(true);
    expect((await charge(h, c.quoteId)).ok).toBe(true);
    await chargeEvent(h, c.quoteId, 'charge.expired', 'expired', 'evt_dsc_exp_3');
    const d = await readyQuote(h, { handle: 'cuarta@example.com' });
    expect((await apply(h, d.quoteId, 'FAKE2')).ok).toBe(true);
    await payQuote(h, c.quoteId, { status: 'paid_late', late: true });
    expect((await codeRow(h, 'FAKE2')).reservedOrderId).toBe(d.orderId);
    expect(await eventKinds(h, 'FAKE2')).toContain('use_conflict');
    const tasks = (await h.repos.boardTasks.listOpen()).filter(
      (t) => t.reason === 'discount_code_conflict_on_payment',
    );
    expect(tasks.map((t) => t.orderId)).toEqual([c.orderId]);
    const payments = (await h.repos.ledgerReader.list({})).filter(
      (e) => e.kind === 'payment_received' && e.orderId === c.orderId,
    );
    expect(payments.map((e) => e.amountMinor)).toEqual([FIXED]);
  });
});

// ---------------------------------------------------------------- concurrency

describe('discount codes: concurrency (in-memory adapter, atomic check-and-set)', () => {
  it('two orders apply the same code at once: exactly one wins', async () => {
    const h = await H();
    await createCode(h, 'TEST1');
    const a = await readyQuote(h);
    const b = await readyQuote(h, { handle: 'segunda@example.com' });
    const [ra, rb] = await Promise.all([apply(h, a.quoteId, 'TEST1'), apply(h, b.quoteId, 'TEST1')]);
    expect([ra.ok, rb.ok].filter(Boolean)).toHaveLength(1);
    const loser = ra.ok ? rb : ra;
    expect(loser.error.code).toBe('discount_code_used');
    const winner = ra.ok ? a : b;
    expect((await codeRow(h)).reservedOrderId).toBe(winner.orderId);
    const discounted = [await h.repos.quotes.get(a.quoteId), await h.repos.quotes.get(b.quoteId)].filter(
      (q) => q?.discountCodeId,
    );
    expect(discounted.map((q) => q?.id)).toEqual([winner.quoteId]);
  });

  it('a code applied while the charge row was being inserted: the QR takes the repriced quote amount', async () => {
    const h = await H();
    await createCode(h, 'TEST1');
    const a = await readyQuote(h);
    // Simulates Postgres ordering: the apply transaction held the quote row lock and committed first; the
    // charge insert (which read the amount before) completes right after it.
    const insert = h.repos.charges.insert;
    h.repos.charges.insert = async (c) => {
      h.repos.charges.insert = insert;
      const code = (await codeRow(h))!;
      await h.repos.discountCodes.reserve(code.id, a.orderId, a.quoteId, h.clock.now());
      await h.repos.quotes.applyDiscount(a.quoteId, code.id, FIXED, LIST_3_ANNUAL);
      return insert(c);
    };
    expect((await decline(h, a.quoteId)).ok).toBe(true);
    const r = await charge(h, a.quoteId);
    expect(r.ok).toBe(true);
    expect(r.data.charge.amount_minor).toBe(FIXED);
    expect(h.provider.calls.at(-1)?.amountMinor).toBe(FIXED);
  });
});

// ---------------------------------------------------------------- MCP registration

describe('discount codes: MCP tools and roles', () => {
  it('apply/remove are held exactly by the roles that issue QRs; no amount in their schemas; no forbidden capability', () => {
    for (const tool of ['apply_discount_code', 'remove_discount_code']) {
      expect(AGENT_ROLES.filter((r) => ROLE_TOOLS[r].includes(tool)).sort()).toEqual(
        AGENT_ROLES.filter((r) => ROLE_TOOLS[r].includes('issue_charge')).sort(),
      );
      const def = TOOLS_BY_NAME.get(tool)!;
      expect(def.capabilities).toEqual(['discount:apply']);
      for (const c of def.capabilities) expect(FORBIDDEN_CAPABILITIES as readonly string[]).not.toContain(c);
      expect(Object.keys(def.input.shape).join(',')).not.toMatch(/amount|price|total|currency/);
    }
    expect(Object.keys(TOOLS_BY_NAME.get('apply_discount_code')!.input.shape).sort()).toEqual([
      'code',
      'quote_id',
    ]);
    expect(ROLE_TOOLS.attention).not.toContain('apply_discount_code');
    // The question is part of the issue_charge and apply_discount_code descriptions.
    expect(TOOLS_BY_NAME.get('issue_charge')!.description).toContain(DISCOUNT_QUESTION_ES);
    expect(TOOLS_BY_NAME.get('apply_discount_code')!.description).toContain(DISCOUNT_QUESTION_ES);
  });

  it('a role without the tool is denied', async () => {
    const h = await H();
    const r = await h.call('attention', 'apply_discount_code', { quote_id: 'quo_x1', code: 'TEST1' });
    expect(r.error.code).toBe('forbidden');
  });
});

// ---------------------------------------------------------------- admin endpoint

describe('discount codes: admin endpoint', () => {
  async function serve(h: Harness, token: string | null = ADMIN_TOKEN) {
    const server = createHttpServer({
      services: h.services,
      executor: h.executor,
      authenticator: new AgentTokenAuthenticator(h.repos.agents),
      logger: h.logger,
      options: {
        mcpMaxBodyBytes: 64 * 1024,
        webhookMaxBodyBytes: 8 * 1024,
        webhookPath: '/webhooks/payments/kaia-pay',
        discountAdmin: token ? { token, ratePerMinute: 1000, trustProxy: false } : null,
      },
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}${DISCOUNT_ADMIN_ROUTE}`;
    const req = async (
      path: string,
      init: { method?: string; body?: unknown; auth?: string | null } = {},
    ) => {
      const res = await fetch(`${base}${path}`, {
        method: init.method ?? 'GET',
        headers: {
          ...(init.auth === null ? {} : { authorization: `Bearer ${init.auth ?? ADMIN_TOKEN}` }),
          'content-type': 'application/json',
        },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
      return { status: res.status, body: (await res.json()) as any };
    };
    return { req, close: () => new Promise<void>((r) => server.close(() => r())) };
  }

  const body = {
    code: 'demo123',
    plan: 'ws-starter',
    term_months: 12,
    seats: 3,
    final_total_bs: '2400.00',
    note: 'fixture',
  };

  it('401 without or with a wrong token (constant-time check), 404 when not configured', async () => {
    const h = await H();
    const s = await serve(h);
    try {
      expect((await s.req('', { auth: null })).status).toBe(401);
      expect((await s.req('', { auth: 'wrong-token-wrong-token-wrong-token-00' })).status).toBe(401);
      expect((await s.req('', { method: 'POST', body, auth: null })).status).toBe(401);
      expect(await h.repos.discountCodes.list({ limit: 10 })).toHaveLength(0);
    } finally {
      await s.close();
    }
    const off = await serve(h, null);
    try {
      expect((await off.req('')).status).toBe(404);
    } finally {
      await off.close();
    }
    expect(h.logLines.join('\n')).not.toContain(ADMIN_TOKEN);
  });

  it('create (201, normalized), duplicate 409, list with filter, get with events, disable rules', async () => {
    const h = await H();
    const s = await serve(h);
    try {
      const created = await s.req('', { method: 'POST', body });
      expect(created.status).toBe(201);
      expect(created.body).toMatchObject({
        code: 'DEMO123',
        plan: 'ws-starter',
        term_months: 12,
        seats: 3,
        final_total_bs: '2400.00',
        final_amount_minor: FIXED,
        currency: 'BOB',
        status: 'active',
      });
      expect((await s.req('', { method: 'POST', body: { ...body, code: ' Demo123 ' } })).status).toBe(409);
      // A total that does not split by the seats is accepted (the invoice gets two lines).
      const odd = await s.req('', {
        method: 'POST',
        body: { ...body, code: 'ODD1000', final_total_bs: '1000.00' },
      });
      expect(odd.status).toBe(201);
      expect(odd.body).toMatchObject({
        code: 'ODD1000',
        final_total_bs: '1000.00',
        final_amount_minor: 100_000,
      });
      // Less than 1 centavo per seat is refused.
      const tiny = await s.req('', {
        method: 'POST',
        body: { ...body, code: 'TINY1', final_total_bs: '0.02' },
      });
      expect(tiny.status).toBe(400);
      expect(tiny.body.error).toBe('invalid_amount');
      const invalid = await s.req('', { method: 'POST', body: { ...body, code: 'SECRETVALUE9', extra: 1 } });
      expect(invalid.status).toBe(400);
      expect(JSON.stringify(invalid.body)).not.toContain('SECRETVALUE9');
      expect((await s.req('', { method: 'POST', body: { ...body, code: 'X-1' } })).body.error).toBe(
        'invalid_code',
      );
      expect(
        (await s.req('', { method: 'POST', body: { ...body, code: 'TERM1', term_months: 7 } })).body.error,
      ).toBe('term_not_supported');

      await s.req('', { method: 'POST', body: { ...body, code: 'FAKE2' } });
      expect((await s.req('?status=active')).body.codes.map((c: any) => c.code).sort()).toEqual([
        'DEMO123',
        'FAKE2',
        'ODD1000',
      ]);
      expect((await s.req('?status=nope')).status).toBe(400);
      const one = await s.req(`/${created.body.id}`);
      expect(one.body.events.map((e: any) => e.kind)).toEqual(['created']);
      expect((await s.req('/demo123')).body.id).toBe(created.body.id);
      expect((await s.req('/NOPE99')).status).toBe(404);

      // Disable: active → ok; again → 409.
      const dis = await s.req('/FAKE2/disable', { method: 'POST', body: { reason: 'fixture' } });
      expect(dis.status).toBe(200);
      expect(dis.body.status).toBe('disabled');
      expect((await s.req('/FAKE2/disable', { method: 'POST' })).body.error).toBe('already_disabled');

      // Reserved (no QR): refused without force; with force the quote gets its total back.
      const a = await readyQuote(h);
      expect((await apply(h, a.quoteId, 'DEMO123')).ok).toBe(true);
      const refused = await s.req(`/${created.body.id}/disable`, { method: 'POST' });
      expect(refused.status).toBe(409);
      expect(refused.body.error).toBe('code_reserved');
      const forced = await s.req(`/${created.body.id}/disable?force=true`, { method: 'POST' });
      expect(forced.status).toBe(200);
      expect(forced.body.status).toBe('disabled');
      expect((await h.repos.quotes.get(a.quoteId))?.amountMinor).toBe(LIST_3_ANNUAL);

      // Used → never disabled.
      await s.req('', { method: 'POST', body: { ...body, code: 'TEST1' } });
      const b = await readyQuote(h, { handle: 'segunda@example.com' });
      expect((await apply(h, b.quoteId, 'TEST1')).ok).toBe(true);
      // Reserved with a QR → refused even with force.
      expect((await charge(h, b.quoteId)).ok).toBe(true);
      expect((await s.req('/TEST1/disable', { method: 'POST', body: { force: true } })).body.error).toBe(
        'code_reserved_with_qr',
      );
      await payQuote(h, b.quoteId);
      const usedRefused = await s.req('/TEST1/disable', { method: 'POST', body: { force: true } });
      expect(usedRefused.status).toBe(409);
      expect(usedRefused.body.error).toBe('code_used');
      expect((await s.req('/TEST1')).body).toMatchObject({ status: 'used', used_order_id: b.orderId });
    } finally {
      await s.close();
    }
    // Code values never reach the logs (also not through the path).
    expect(h.logLines.join('\n')).not.toMatch(/DEMO123|FAKE2|TEST1|SECRETVALUE9/i);
  });

  it('service-level errors are typed (status + code)', async () => {
    const h = await H();
    await expect(createCode(h, 'TEST1', { planSku: 'ws-unknown' })).rejects.toBeInstanceOf(
      DiscountAdminError,
    );
    await expect(createCode(h, 'TEST1', { seats: 0 })).rejects.toMatchObject({
      code: 'invalid_seats',
      status: 400,
    });
    await createCode(h, 'TEST1');
    await expect(createCode(h, 'test1')).rejects.toMatchObject({ code: 'duplicate_code', status: 409 });
  });
});
