import { describe, expect, it } from 'vitest';
import { pendingBalanceNoticeEs } from '../../src/domain/customer-copy.js';
import { quotePage } from '../../src/http/portal-views.js';
import {
  amountToMinor,
  checkCaps,
  costPerSeatMonth,
  defaultLowBalanceMinor,
  quoteAccountEquivalentMinor,
  requiredWithMargin,
  wholesaleCost,
} from '../../src/domain/rc-balance.js';
import {
  confirmContact,
  createHarness,
  type Harness,
  invoiceTrail,
  payQuote,
  TEST_FINANCE_EMAIL,
  TEST_RC_CUSTOMER_ID,
  verifyLeadContact,
} from '../helpers/harness.js';

/**
 * Reseller provider balance gate (docs/reseller-provider-balance.md). The reseller provider account currency
 * is BOB. Fixture figures (fictitious): ws-starter costs Bs 1.00 per seat-month, ws-standard Bs 2.00; margin
 * 10 %; workspace is sold for 12 months only, so the default quote (ws-starter × 2 × 12) costs Bs 24.00 and
 * requires Bs 26.40; caps USD 15 per order / USD 25 per day = Bs 150 / Bs 250 at the stored test rate 10.00;
 * low-balance threshold Bs 48. The harness clock starts Tuesday 2026-03-10 08:00 in La Paz (open).
 */

// No invoicing configured here (INVOICE_REQUIRE_BILLING_IDENTITY off, no identity recorded): the invoice is
// still owed, so the notice carries the invoice sentence. The "sin factura" variant: rc-invoicing.test.ts.
const NOTICE_HOURS =
  'Tu licencia se activa dentro de las 2 horas hábiles siguientes al pago (lunes a viernes y sábados hasta las ' +
  '16:00). Tu factura está siendo emitida, te llega por correo apenas la emita nuestro proveedor. ¿Deseas continuar?';
const NOTICE_NEXT_DAY =
  'Tu licencia se activa el próximo día hábil antes de las 10:00 (lunes a viernes y sábados hasta las 16:00). ' +
  'Tu factura está siendo emitida, te llega por correo apenas la emita nuestro proveedor. ¿Deseas continuar?';
const NOTICE_HOURS_SIN_FACTURA =
  'Tu licencia se activa dentro de las 2 horas hábiles siguientes al pago (lunes a viernes y sábados hasta las ' +
  '16:00). ¿Deseas continuar?';
const NOTICE_NEXT_DAY_SIN_FACTURA =
  'Tu licencia se activa el próximo día hábil antes de las 10:00 (lunes a viernes y sábados hasta las 16:00). ' +
  '¿Deseas continuar?';

let seq = 0;
async function newQuote(
  h: Harness,
  o: { quantity?: number; sku?: string; termMonths?: number; handle?: string } = {},
) {
  const lead = await h.call('sales', 'upsert_lead', {
    channel: 'email',
    handle: o.handle ?? `cliente+${++seq}@example.com`,
    display_name: 'Cliente Prueba',
  });
  if (!lead.ok) throw new Error(JSON.stringify(lead.error));
  await verifyLeadContact(h, lead.data.lead_id);
  const q = await h.call('sales', 'create_quote', {
    lead_id: lead.data.lead_id,
    product_type: 'workspace',
    sku: o.sku ?? 'ws-starter',
    quantity: o.quantity ?? 2,
    term_months: o.termMonths ?? 12,
    facts: { domain: 'example-customer.test' },
  });
  if (!q.ok) throw new Error(JSON.stringify(q.error));
  if (q.data.order_state === 'quoted') {
    const acc = await h.call('sales', 'accept_quote_terms', {
      order_id: q.data.order_id,
      quote_id: q.data.quote.quote_id,
      accepted_policies: q.data.quote.policies_to_disclose,
    });
    if (!acc.ok) throw new Error(JSON.stringify(acc.error));
    await confirmContact(h, q.data.order_id);
  }
  return {
    leadId: lead.data.lead_id as string,
    orderId: q.data.order_id as string,
    quoteId: q.data.quote.quote_id as string,
    data: q.data,
  };
}

/** The customer answered «no» to the discount-code question (decline_discount_code), then the QR. */
const charge = async (h: Harness, quoteId: string) => {
  await h.call('sales', 'decline_discount_code', { quote_id: quoteId });
  return h.call('sales', 'issue_charge', { quote_id: quoteId });
};
const acceptNotice = (h: Harness, orderId: string, quoteId: string) =>
  h.call('sales', 'accept_activation_notice', { order_id: orderId, quote_id: quoteId, accepted: true });
const confirmData = (h: Harness, orderId: string) => {
  const values = { domain: 'example-customer.test', adminEmail: 'admin@example-customer.test' };
  return h.call('sales', 'confirm_provisioning_data', {
    order_id: orderId,
    values,
    read_back_values: values,
  });
};
const state = async (h: Harness, orderId: string) => (await h.repos.orders.get(orderId))?.state;

/** Quote → (notice) → QR → data confirmed → verified payment. */
async function paidOrder(h: Harness, o: Parameters<typeof newQuote>[1] = {}) {
  const q = await newQuote(h, o);
  if (q.data.fulfillment_mode === 'pending_balance')
    expect((await acceptNotice(h, q.orderId, q.quoteId)).ok).toBe(true);
  const c = await charge(h, q.quoteId);
  if (!c.ok) throw new Error(JSON.stringify(c.error));
  await confirmData(h, q.orderId);
  await payQuote(h, q.quoteId);
  await h.services.rc?.flush();
  return q;
}

const tags = (h: Harness, tag: string) => h.email.sent.filter((m) => m.tag === tag);
const events = (h: Harness, event: string) => (h.financeWebhook?.sent ?? []).filter((d) => d.event === event);

describe('Reseller provider gate: pure rules', () => {
  it('margin math rounds up to the centavo', () => {
    expect(requiredWithMargin(200, 10)).toBe(220);
    expect(requiredWithMargin(199, 10)).toBe(219); // 218.9 → 219
    expect(requiredWithMargin(1000, 2.5)).toBe(1025);
    expect(requiredWithMargin(1234, 0)).toBe(1234);
    expect(amountToMinor(100)).toBe(10_000);
    expect(amountToMinor(12.5)).toBe(1250);
  });

  it('cost table: a number for every operation, or { new, renewal }; else the quote amount (fallback_quote)', () => {
    const table = { 'ws-starter': 100, 'ws-plus': { new: 900, renewal: 800 } };
    const o = { sku: 'ws-starter', quantity: 3, termMonths: 12, operation: 'new' as const };
    expect(wholesaleCost(table, o, 9999)).toEqual({ costMinor: 3600, costSource: 'cost_table' });
    expect(wholesaleCost(table, { ...o, operation: 'renewal' }, 9999)).toEqual({
      costMinor: 3600,
      costSource: 'cost_table',
    });
    expect(wholesaleCost(table, { ...o, sku: 'ws-plus' }, null)).toEqual({
      costMinor: 32_400,
      costSource: 'cost_table',
    });
    expect(wholesaleCost(table, { ...o, sku: 'ws-plus', operation: 'renewal' }, null)).toEqual({
      costMinor: 28_800,
      costSource: 'cost_table',
    });
    expect(costPerSeatMonth({ new: 5, renewal: 4 }, 'renewal')).toBe(4);
    expect(wholesaleCost(table, { ...o, sku: 'ws-standard' }, 7992)).toEqual({
      costMinor: 7992,
      costSource: 'fallback_quote',
    });
    expect(wholesaleCost(table, { ...o, sku: 'ws-standard' }, null)).toBeNull();
  });

  it('fallback: the quote amount in the account currency (exact integer conversion)', () => {
    const rate = 10_250_000n;
    const base = {
      amountMinor: 1600,
      currency: 'BOB',
      billableUnits: 2,
      listCurrency: 'USD',
      listUnitPriceMinor: 111,
      fx: null,
    };
    // Charged in BOB (the account currency): the charged amount as is.
    expect(quoteAccountEquivalentMinor(base, 'BOB', rate)).toBe(1600);
    // Charged in USD: × 10.25, rounded up (222 × 10.25 = 2275.5 → 2276).
    expect(quoteAccountEquivalentMinor({ ...base, currency: 'USD', amountMinor: 222 }, 'BOB', rate)).toBe(
      2276,
    );
    // USD account: the old rule (USD list total, or BOB charged amount converted back at the table rate).
    expect(quoteAccountEquivalentMinor(base, 'USD', 1_000_000n)).toBe(222);
    expect(
      quoteAccountEquivalentMinor(
        {
          ...base,
          listCurrency: 'BOB',
          listUnitPriceMinor: 800,
          fx: { from: 'USD', to: 'BOB', rateMicros: '7000000', bufferBps: 250 },
        },
        'USD',
        1_000_000n,
      ),
    ).toBe(229);
    expect(
      quoteAccountEquivalentMinor(
        { ...base, listCurrency: 'BOB', listUnitPriceMinor: 800, currency: 'EUR' },
        'BOB',
        rate,
      ),
    ).toBe(1600);
    expect(
      quoteAccountEquivalentMinor({ ...base, listCurrency: 'EUR', currency: 'GBP' }, 'BOB', rate),
    ).toBeNull();
  });

  it('fallback, USD account, quote charged in BOB without FX: converted at the stored USD→BOB rate, rounded UP', () => {
    const bobQuote = {
      amountMinor: 24_024,
      currency: 'BOB',
      billableUnits: 24,
      listCurrency: 'BOB',
      listUnitPriceMinor: 1001,
      fx: null,
    };
    // No rate known: still unknown (→ cap_review), as before.
    expect(quoteAccountEquivalentMinor(bobQuote, 'USD', 1_000_000n)).toBeNull();
    expect(quoteAccountEquivalentMinor(bobQuote, 'USD', 1_000_000n, null)).toBeNull();
    // Bs 240.24 / 10.00 = USD 24.024 → 2403 cents (never understated).
    expect(quoteAccountEquivalentMinor(bobQuote, 'USD', 1_000_000n, 10_000_000n)).toBe(2403);
    // Exact division stays exact: Bs 240.00 / 10.00 = USD 24.00.
    expect(
      quoteAccountEquivalentMinor({ ...bobQuote, amountMinor: 24_000 }, 'USD', 1_000_000n, 10_000_000n),
    ).toBe(2400);
    // A non-integer rate (fictitious 6.960000): 24 024 / 6.96 = 3451.72… → 3452.
    expect(quoteAccountEquivalentMinor(bobQuote, 'USD', 1_000_000n, 6_960_000n)).toBe(3452);
    // The FX the quote carries still wins over the stored rate.
    expect(
      quoteAccountEquivalentMinor(
        { ...bobQuote, fx: { from: 'USD', to: 'BOB', rateMicros: '7000000', bufferBps: 250 } },
        'USD',
        1_000_000n,
        10_000_000n,
      ),
    ).toBe(3432);
    // A BOB account ignores the extra rate (the charged amount is already in the account currency).
    expect(quoteAccountEquivalentMinor(bobQuote, 'BOB', 10_000_000n, 99_000_000n)).toBe(24_024);
  });

  it('caps per order and per day (account currency); low-balance default', () => {
    const caps = { maxOrderMinor: 100_000, maxDayMinor: 400_000 };
    expect(checkCaps(100_000, 0, caps)).toEqual({ ok: true });
    expect(checkCaps(100_001, 0, caps)).toEqual({ ok: false, reason: 'rc_order_usd_cap_exceeded' });
    expect(checkCaps(90_000, 310_001, caps)).toEqual({ ok: false, reason: 'rc_day_usd_cap_exceeded' });
    expect(defaultLowBalanceMinor({ 'ws-standard': 600 }, 10_000_000n)).toBe(14_400);
    expect(defaultLowBalanceMinor({ 'ws-standard': { new: 600, renewal: 500 } }, 10_000_000n)).toBe(14_400);
    // No ws-standard entry: the USD fallback (150) at the rate (Bs 1500.00, the example threshold).
    expect(defaultLowBalanceMinor({}, 10_000_000n)).toBe(150_000);
    // USD account (identity rate, cost table in USD cents): thresholds are in USD.
    expect(defaultLowBalanceMinor({ 'ws-standard': 70 }, 1_000_000n)).toBe(1_680);
    expect(defaultLowBalanceMinor({}, 1_000_000n)).toBe(150_00);
  });

  it('pending-balance notice: exact text, ETA phrase by business hours, invoice sentence only with an invoice', () => {
    expect(pendingBalanceNoticeEs({ eta: 'within_business_hours', withInvoice: true })).toBe(NOTICE_HOURS);
    expect(pendingBalanceNoticeEs({ eta: 'next_business_day', withInvoice: true })).toBe(NOTICE_NEXT_DAY);
    expect(pendingBalanceNoticeEs({ eta: 'within_business_hours', withInvoice: false })).toBe(
      NOTICE_HOURS_SIN_FACTURA,
    );
    expect(pendingBalanceNoticeEs({ eta: 'next_business_day', withInvoice: false })).toBe(
      NOTICE_NEXT_DAY_SIN_FACTURA,
    );
    for (const withInvoice of [true, false])
      for (const eta of ['within_business_hours', 'next_business_day'] as const)
        expect(pendingBalanceNoticeEs({ eta, withInvoice })).not.toMatch(/te llega hoy/);
  });
});

describe('Reseller provider gate disabled (OT_RC_ENABLED=false): previous behaviour', () => {
  it('no gate fields, no reseller provider rows, provisioning through the configured wholesaler; invoice hook once', async () => {
    const h = await createHarness();
    expect(h.services.rc).toBeNull();
    const q = await newQuote(h);
    expect(q.data).not.toHaveProperty('fulfillment_mode');
    expect(q.data.next_step).toMatch(
      /accept_quote_terms echoing policies_to_disclose exactly\. Right before the QR ask "¿Tienes un código de descuento\?"/,
    );
    expect((await charge(h, q.quoteId)).ok).toBe(true);
    await confirmData(h, q.orderId);
    await payQuote(h, q.quoteId);
    expect(await state(h, q.orderId)).toBe('active');
    expect(h.wholesaler.calls).toHaveLength(1);
    expect(await h.repos.rc.getGate(q.orderId)).toBeNull();
    expect(await h.repos.rc.ledgerTotals()).toEqual([]);
    expect(await invoiceTrail(h, q.quoteId)).toEqual({ jobs: 0, tasks: 1 });
    const status = await h.call('sales', 'get_order_status', { order_id: q.orderId });
    expect(status.data).not.toHaveProperty('fulfillment');
    expect((await acceptNotice(h, q.orderId, q.quoteId)).error.code).toBe('conflict');
    expect((await h.call('finance_supervisor', 'get_wholesaler_reconciliation', {})).data).toEqual({
      enabled: false,
    });
  });
});

describe('Reseller provider gate: fits path (reservation → automatic activation)', () => {
  it('reserves at quote, pins at payment, buys once at the reseller provider, consumes the reservation and writes the ledger', async () => {
    const h = await createHarness({ rc: { balanceMinor: 100_00 } });
    const q = await newQuote(h);
    expect(q.data.fulfillment_mode).toBe('reserved');
    expect(q.data.activation_notice).toBeNull();
    let r = await h.repos.rc.getReservation(q.orderId);
    expect(r).toMatchObject({ amountMinor: 2640, status: 'active' });
    const quote = await h.repos.quotes.get(q.quoteId);
    expect(r?.expiresAt).toEqual(quote?.validUntil);

    const c = await charge(h, q.quoteId);
    expect(c.ok).toBe(true);
    r = await h.repos.rc.getReservation(q.orderId);
    expect(r?.expiresAt?.toISOString()).toBe(c.data.charge.expires_at);

    await confirmData(h, q.orderId);
    expect(h.rcClient?.calls).toHaveLength(0);
    await payQuote(h, q.quoteId);
    await h.services.rc?.flush();

    expect(await state(h, q.orderId)).toBe('active');
    expect(h.rcClient?.calls).toEqual([
      {
        orderId: q.orderId,
        domain: 'example-customer.test',
        seats: 2,
        months: 12,
        planId: 'plan-fx-1',
        customerId: TEST_RC_CUSTOMER_ID,
      },
    ]);
    expect(h.rcClient?.balance).toBe(7600);
    expect((await h.repos.rc.getReservation(q.orderId))?.status).toBe('consumed');
    const gate = await h.repos.rc.getGate(q.orderId);
    expect(gate?.paidAt).not.toBeNull();
    expect(gate?.activatedAt).not.toBeNull();
    const ledger = await h.repos.rc.listLedgerForOrder(q.orderId);
    expect(ledger.map((e) => e.kind)).toEqual([
      'reservation',
      'rc_order_attempt',
      'rc_debit',
      'balance_snapshot',
    ]);
    const debit = ledger.find((e) => e.kind === 'rc_debit');
    expect(debit).toMatchObject({
      currency: 'BOB',
      amountMinor: 2400,
      rcOrderId: 'rc-fake-1',
      detail: 'amount:rc_reported',
    });
    expect(debit?.balanceBeforeMinor).toBe(10_000);
    expect(ledger.find((e) => e.kind === 'balance_snapshot')?.balanceAfterMinor).toBe(7600);
    expect(gate?.currency).toBe('BOB');
    // Invoice hook at payment confirmation, exactly once.
    expect(await invoiceTrail(h, q.quoteId)).toEqual({ jobs: 0, tasks: 1 });
    // No finance alert on the happy path; the customer gets the "licence active" notice (once).
    expect(h.email.sent.filter((m) => m.tag.startsWith('rc_')).map((m) => m.tag)).toEqual([
      'rc_license_active',
    ]);
    expect(h.waHook?.orderIds).toEqual([q.orderId]);

    // A second advance / webhook never buys again, and never notifies again.
    await h.services.fulfillment.advance(q.orderId);
    await payQuote(h, q.quoteId);
    expect(h.rcClient?.calls).toHaveLength(1);
    expect(await invoiceTrail(h, q.quoteId)).toEqual({ jobs: 0, tasks: 1 });
    expect(tags(h, 'rc_license_active')).toHaveLength(1);
    expect(h.waHook?.orderIds).toEqual([q.orderId]);
  });

  it('re-checks the real balance before buying: no longer fits → awaiting_balance, no reseller provider call', async () => {
    const h = await createHarness({ rc: { balanceMinor: 100_00 } });
    const q = await newQuote(h);
    expect(q.data.fulfillment_mode).toBe('reserved');
    expect((await charge(h, q.quoteId)).ok).toBe(true);
    h.rcClient?.setBalance(100);
    await confirmData(h, q.orderId);
    await payQuote(h, q.quoteId);
    await h.services.rc?.flush();
    expect(await state(h, q.orderId)).toBe('awaiting_balance');
    expect(h.rcClient?.calls).toHaveLength(0);
    expect((await h.repos.rc.getReservation(q.orderId))?.status).toBe('released');
    expect(tags(h, 'rc_awaiting_balance')).toHaveLength(1);
    expect(events(h, 'rc.order.awaiting_balance')).toHaveLength(1);
  });

  it('the reseller provider refuses the order → failed + provisioning_failure task, reservation released, rc_debit_failed', async () => {
    const h = await createHarness({ rc: { balanceMinor: 100_00 } });
    if (h.rcClient) h.rcClient.failOrdersWith = 'rc_rejected';
    const q = await paidOrder(h);
    expect(await state(h, q.orderId)).toBe('failed');
    expect((await h.repos.rc.getReservation(q.orderId))?.status).toBe('released');
    const kinds = (await h.repos.rc.listLedgerForOrder(q.orderId)).map((e) => e.kind);
    expect(kinds).toContain('rc_debit_failed');
    expect(kinds).not.toContain('rc_debit');
    const tasks = await h.repos.boardTasks.listOpen();
    expect(tasks.find((t) => t.orderId === q.orderId && t.kind === 'provisioning_failure')?.reason).toBe(
      'rc_rejected',
    );
    expect((await h.repos.rc.getGate(q.orderId))?.releasedAt).not.toBeNull();
  });

  it('an order with a reseller provider attempt already recorded is never bought again (held for humans)', async () => {
    const h = await createHarness({ rc: { balanceMinor: 100_00 } });
    const q = await newQuote(h);
    await h.repos.rc.appendLedger(
      {
        id: 'rcl_manual_fixture',
        orderId: q.orderId,
        kind: 'rc_order_attempt',
        currency: 'BOB',
        amountMinor: 2640,
        rcOrderId: null,
        balanceBeforeMinor: null,
        balanceAfterMinor: null,
        detail: null,
        createdBy: 'test',
      },
      h.clock.now(),
    );
    expect((await charge(h, q.quoteId)).ok).toBe(true);
    await confirmData(h, q.orderId);
    await payQuote(h, q.quoteId);
    expect(await state(h, q.orderId)).toBe('awaiting_human');
    expect((await h.repos.orders.get(q.orderId))?.holdReason).toBe('rc_order_already_attempted');
    expect(h.rcClient?.calls).toHaveLength(0);
    await expect(
      h.repos.rc.appendLedger(
        {
          id: 'rcl_manual_fixture_2',
          orderId: q.orderId,
          kind: 'rc_order_attempt',
          currency: 'BOB',
          amountMinor: 1,
          rcOrderId: null,
          balanceBeforeMinor: null,
          balanceAfterMinor: null,
          detail: null,
          createdBy: 'test',
        },
        h.clock.now(),
      ),
    ).rejects.toMatchObject({ code: 'conflict' });
  });
});

describe('Reseller provider gate: pending-balance path', () => {
  it('does not fit → pending_balance with the exact notice; no QR before the acceptance is recorded', async () => {
    const h = await createHarness({ rc: { balanceMinor: 100 } });
    const q = await newQuote(h);
    expect(q.data.fulfillment_mode).toBe('pending_balance');
    expect(q.data.activation_notice).toBe(NOTICE_HOURS);
    expect(q.data.next_step).toMatch(/accept_activation_notice/);
    expect(await h.repos.rc.getReservation(q.orderId)).toBeNull();

    const refused = await charge(h, q.quoteId);
    expect(refused.ok).toBe(false);
    expect(refused.error.code).toBe('balance_notice_not_accepted');
    expect(await h.repos.charges.getByQuote(q.quoteId)).toBeNull();

    // `accepted` must be literally true.
    expect(
      (
        await h.call('sales', 'accept_activation_notice', {
          order_id: q.orderId,
          quote_id: q.quoteId,
          accepted: false,
        })
      ).error.code,
    ).toBe('invalid_input');
    const acc = await acceptNotice(h, q.orderId, q.quoteId);
    expect(acc.ok).toBe(true);
    expect(acc.data.activation_notice).toBe(NOTICE_HOURS);
    const gate = await h.repos.rc.getGate(q.orderId);
    expect(gate?.noticeAcceptedAt?.toISOString()).toBe(acc.data.accepted_at);
    expect((await charge(h, q.quoteId)).ok).toBe(true);
    const status = await h.call('sales', 'get_order_status', { order_id: q.orderId });
    expect(status.data.fulfillment).toMatchObject({
      fulfillment_mode: 'pending_balance',
      activation_notice: NOTICE_HOURS,
      activation_notice_accepted: true,
    });
  });

  it('outside business hours the ETA becomes "el próximo día hábil antes de las 10:00"', async () => {
    const h = await createHarness({ rc: { balanceMinor: 0 } });
    h.clock.set('2026-03-15T15:00:00.000Z'); // Sunday 11:00 La Paz
    const q = await newQuote(h);
    expect(q.data.activation_notice).toBe(NOTICE_NEXT_DAY);
    expect((await h.repos.rc.getGate(q.orderId))?.eta).toBe('next_business_day');
  });

  it('unreadable reseller provider balance at quote → pending_balance (fail closed), logged as rc_balance_unavailable', async () => {
    const h = await createHarness({ rc: { balanceMinor: 1_000_00 } });
    if (h.rcClient) h.rcClient.unavailable = true;
    const q = await newQuote(h);
    expect(q.data.fulfillment_mode).toBe('pending_balance');
    expect(h.logLines.some((l) => l.includes('rc_balance_unavailable'))).toBe(true);
  });

  it('paid → awaiting_balance at once; finance e-mail + signed webhook payload; invoice hook once; SLA set', async () => {
    const h = await createHarness({ rc: { balanceMinor: 50 } });
    const q = await newQuote(h, { handle: 'cliente@example.com' });
    await acceptNotice(h, q.orderId, q.quoteId);
    expect((await charge(h, q.quoteId)).ok).toBe(true);
    await payQuote(h, q.quoteId); // data not confirmed yet
    await h.services.rc?.flush();
    expect(await state(h, q.orderId)).toBe('awaiting_balance');
    expect(h.rcClient?.calls).toHaveLength(0);
    expect(await invoiceTrail(h, q.quoteId)).toEqual({ jobs: 0, tasks: 1 });
    const gate = await h.repos.rc.getGate(q.orderId);
    // Paid Tuesday 08:00 La Paz → SLA 10:00 La Paz.
    expect(gate?.slaDueAt?.toISOString()).toBe('2026-03-10T14:00:00.000Z');

    const [mail] = tags(h, 'rc_awaiting_balance');
    expect(mail?.to).toBe(TEST_FINANCE_EMAIL);
    expect(mail?.from).toBe('notices');
    for (const line of [
      `Pedido: ${q.orderId}`,
      'Plan: ws-starter',
      'Cantidad: 2',
      'Plazo: 12 meses',
      'Costo requerido (incluye margen): BOB 26.40 (≈ USD 2.64) (cost_table)',
      'Saldo actual del proveedor reseller: BOB 0.50 (≈ USD 0.05)',
      'Reservado: BOB 0.00 (≈ USD 0.00)',
      'Disponible: BOB 0.50 (≈ USD 0.05)',
      'Faltante: BOB 25.90 (≈ USD 2.59)',
      'Razón social: (pendiente)',
    ])
      expect(mail?.text).toContain(line);
    expect(mail?.text).not.toMatch(/cliente@example\.com|admin@example-customer|\+591|NIT/);

    const [d] = events(h, 'rc.order.awaiting_balance');
    expect(d?.payload).toEqual({
      event: 'rc.order.awaiting_balance',
      delivery_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      occurred_at: expect.any(String),
      currency: 'BOB',
      order: {
        ref: q.orderId,
        sku: 'ws-starter',
        quantity: 2,
        term_months: 12,
        required: '26.40',
        cost_source: 'cost_table',
        paid_at: gate?.paidAt?.toISOString(),
        sla_due_at: '2026-03-10T14:00:00.000Z',
      },
      balance: {
        rc_balance: '0.50',
        reserved: '0.00',
        available: '0.50',
        shortfall: '25.90',
        low_threshold: '48.00',
      },
      billing_name: null,
    });

    // Data can still be confirmed while waiting; nothing is bought.
    expect((await confirmData(h, q.orderId)).data.state).toBe('awaiting_balance');
    expect(h.rcClient?.calls).toHaveLength(0);
  });

  it('alerts skipped gracefully when the finance e-mail and webhook are not configured', async () => {
    const h = await createHarness({ rc: { balanceMinor: 0, webhook: false, financeAlertEmail: null } });
    const q = await paidOrder(h);
    expect(await state(h, q.orderId)).toBe('awaiting_balance');
    expect(tags(h, 'rc_awaiting_balance')).toEqual([]);
    expect(h.logLines.some((l) => l.includes('OT_FINANCE_ALERT_EMAIL not set'))).toBe(true);
    expect(h.logLines.some((l) => l.includes('finance webhook not configured'))).toBe(true);
  });

  it('the razón social (only) reaches finance alerts once the board recorded it', async () => {
    const h = await createHarness({ rc: { balanceMinor: 100_00 } });
    const first = await paidOrder(h, { handle: 'cliente@example.com' });
    expect(await state(h, first.orderId)).toBe('active');
    const customer = await h.repos.customers.getByLead(first.leadId);
    await h.services.accounts.setBillingData(
      customer?.id as string,
      { legalName: 'EMPRESA FICTICIA S.R.L.', nit: '1020304050' },
      'board:test',
    );
    h.rcClient?.setBalance(0);
    const second = await paidOrder(h, { handle: 'cliente@example.com' });
    expect(await state(h, second.orderId)).toBe('awaiting_balance');
    const [mail] = tags(h, 'rc_awaiting_balance');
    expect(mail?.text).toContain('Razón social: EMPRESA FICTICIA S.R.L.');
    expect(mail?.text).not.toContain('1020304050');
    const [d] = events(h, 'rc.order.awaiting_balance');
    expect(d?.payload.billing_name).toBe('EMPRESA FICTICIA S.R.L.');
    expect(JSON.stringify(d?.payload)).not.toMatch(/1020304050|example\.com|example-customer/);
  });
});

describe('Reseller provider gate: "Mi cuenta" renewal quotes', () => {
  it('the portal shows the exact notice and its checkbox records the acceptance before the QR', async () => {
    const h = await createHarness({ rc: { balanceMinor: 100_00 } });
    const first = await paidOrder(h, { handle: 'cliente@example.com' });
    const customer = await h.repos.customers.getByLead(first.leadId);
    h.rcClient?.setBalance(0);
    const lead = first.leadId;
    const q = await h.call('sales', 'create_quote', {
      lead_id: lead,
      product_type: 'workspace',
      sku: 'ws-starter',
      quantity: 2,
      term_months: 12,
      facts: { domain: 'example-customer.test' },
    });
    expect(q.data.fulfillment_mode).toBe('pending_balance');
    const view = await h.services.accounts.quoteView(customer!.id, q.data.quote.quote_id);
    expect(view.activationNotice).toBe(NOTICE_HOURS);
    const page = quotePage({
      csrf: 'csrf-fixture',
      quoteId: view.quote.id,
      plan: view.plan,
      domain: 'example-customer.test',
      quantity: view.quote.quantity,
      termMonths: view.quote.termMonths,
      display: view.display,
      validUntil: view.quote.validUntil,
      expired: view.expired,
      orderState: view.order.state,
      held: false,
      termsAccepted: view.termsAccepted,
      policies: view.policies.map((p) => ({
        title: p.title,
        version: p.ref.version,
        content: p.content,
        current: p.current,
      })),
      activationNotice: view.activationNotice,
      charge: null,
    });
    expect(page).toContain('Tu licencia se activa dentro de las 2 horas hábiles siguientes al pago');
    expect(page).toContain('el plazo de activación');
    const r = await h.services.accounts.acceptAndCharge({ customerId: customer!.id, quoteId: view.quote.id });
    expect(r.status).toBe('charge_issued');
    expect((await h.repos.rc.getGate(q.data.order_id))?.noticeAcceptedAt).not.toBeNull();
  });
});

describe('Reseller provider gate: caps (never auto-buy outside them)', () => {
  it('over the per-order USD cap → awaiting_human + cap_review, no reservation', async () => {
    const h = await createHarness({ rc: { balanceMinor: 1_000_000_00 } });
    const q = await newQuote(h, { sku: 'ws-standard', quantity: 9, termMonths: 12 }); // Bs 237.60 > Bs 150.00
    expect(q.data.order_state).toBe('awaiting_human');
    expect(q.data.hold_reason).toBe('rc_order_usd_cap_exceeded');
    expect(await h.repos.rc.getGate(q.orderId)).toBeNull();
    const tasks = await h.repos.boardTasks.listOpen();
    expect(tasks.some((t) => t.orderId === q.orderId && t.kind === 'cap_review')).toBe(true);
  });

  it('over the daily USD cap (La Paz day) → held; the next day fits again', async () => {
    const h = await createHarness({ rc: { balanceMinor: 1_000_000_00 } });
    const a = await newQuote(h, { sku: 'ws-standard', quantity: 5, termMonths: 12 }); // Bs 132.00 ≤ Bs 150.00
    expect(a.data.fulfillment_mode).toBe('reserved');
    const b = await newQuote(h, { sku: 'ws-standard', quantity: 5, termMonths: 12 }); // Bs 264.00 > Bs 250.00
    expect(b.data.hold_reason).toBe('rc_day_usd_cap_exceeded');
    h.clock.advanceHours(24);
    const c = await newQuote(h, { sku: 'ws-standard', quantity: 5, termMonths: 12 });
    expect(c.data.fulfillment_mode).toBe('reserved');
  });

  it('pending-balance orders count toward the day cap too', async () => {
    const h = await createHarness({ rc: { balanceMinor: 0 } });
    const a = await newQuote(h, { sku: 'ws-standard', quantity: 5, termMonths: 12 });
    expect(a.data.fulfillment_mode).toBe('pending_balance');
    const b = await newQuote(h, { sku: 'ws-standard', quantity: 5, termMonths: 12 });
    expect(b.data.hold_reason).toBe('rc_day_usd_cap_exceeded');
  });
});

describe('Reseller provider gate: reservations are race-safe and expire', () => {
  it('two concurrent quotes cannot both reserve the last dollars', async () => {
    const h = await createHarness({ rc: { balanceMinor: 30_00 } });
    const quotes = await Promise.all([newQuote(h), newQuote(h), newQuote(h)]);
    const modes = quotes.map((q) => q.data.fulfillment_mode).sort();
    expect(modes).toEqual(['pending_balance', 'pending_balance', 'reserved']);
    expect(await h.repos.rc.sumActiveReservations(h.clock.now(), 'BOB')).toBe(2640);
  });

  it('an expired reservation is released (ledger) and frees the balance for the next quote', async () => {
    const h = await createHarness({ rc: { balanceMinor: 30_00 } });
    const a = await newQuote(h);
    expect(a.data.fulfillment_mode).toBe('reserved');
    expect((await newQuote(h)).data.fulfillment_mode).toBe('pending_balance');
    h.clock.advanceHours(25); // quote validity 24 h, no QR issued
    const c = await newQuote(h);
    expect(c.data.fulfillment_mode).toBe('reserved');
    expect((await h.repos.rc.getReservation(a.orderId))?.status).toBe('expired');
    const release = (await h.repos.rc.listLedgerForOrder(a.orderId)).find(
      (e) => e.kind === 'reservation_release',
    );
    expect(release).toMatchObject({ amountMinor: 2640, detail: 'expired' });
    expect((await h.repos.rc.getGate(a.orderId))?.releasedAt).not.toBeNull();
  });
});

describe('Reseller provider sums never mix currencies', () => {
  it('reservations, awaiting totals and the day cap count only rows of the requested currency', async () => {
    const h = await createHarness({ rc: { balanceMinor: 1_000_00 } });
    const reserved = await newQuote(h); // BOB gate + active reservation 26.40
    h.rcClient?.setBalance(0);
    const awaitingBob = await paidOrder(h); // BOB gate, awaiting 26.40, no reservation
    expect(await state(h, awaitingBob.orderId)).toBe('awaiting_balance');
    // Rows kept from a period with another account currency (fictitious, never restated): USD gate + reservation.
    const now = h.clock.now();
    const gate = await h.repos.rc.getGate(reserved.orderId);
    if (!gate) throw new Error('gate expected');
    const usdId = 'ord_usd_era_fixture';
    await h.repos.rc.insertGate({
      ...gate,
      orderId: usdId,
      currency: 'USD',
      requiredMinor: 9_99,
      costMinor: 9_08,
    });
    await h.repos.rc.insertReservation({
      id: 'rcr_usd_era_fixture',
      orderId: usdId,
      amountMinor: 9_99,
      status: 'active',
      expiresAt: null,
      createdAt: now,
      updatedAt: now,
    });

    expect(await h.repos.rc.sumActiveReservations(now, 'BOB')).toBe(2640);
    expect(await h.repos.rc.sumActiveReservations(now, 'USD')).toBe(9_99);
    expect(await h.repos.rc.sumActiveReservations(now, 'USD', usdId)).toBe(0);
    expect((await h.repos.rc.reservationTotals('USD')).find((r) => r.status === 'active')?.sumMinor).toBe(
      9_99,
    );
    expect((await h.repos.rc.reservationTotals('BOB')).find((r) => r.status === 'active')?.sumMinor).toBe(
      2640,
    );
    expect(await h.repos.rc.awaitingBalanceTotals('BOB')).toEqual({ count: 1, sumRequiredMinor: 2640 });
    expect(await h.repos.rc.awaitingBalanceTotals('USD')).toEqual({ count: 0, sumRequiredMinor: 0 });
    const day = { from: new Date(now.getTime() - 3_600_000), to: new Date(now.getTime() + 3_600_000) };
    expect(await h.repos.rc.sumRequiredCreatedBetween(day.from, day.to, 'USD')).toBe(9_99);
    // The service reads its own (BOB) rows only: the USD reservation does not shrink the BOB balance.
    expect((await h.services.rc?.snapshot())?.reservedMinor).toBe(2640);

    // A reservation whose gate is missing has no known currency: it still counts (conservative).
    await h.repos.rc.insertReservation({
      id: 'rcr_gateless_fixture',
      orderId: 'ord_gateless_fixture',
      amountMinor: 1_00,
      status: 'active',
      expiresAt: null,
      createdAt: now,
      updatedAt: now,
    });
    expect(await h.repos.rc.sumActiveReservations(now, 'BOB')).toBe(2740);
    expect(await h.repos.rc.sumActiveReservations(now, 'USD')).toBe(10_99);
  });
});

describe('Reseller provider release (finance)', () => {
  async function threeWaiting(h: Harness) {
    const orders = [];
    for (let i = 0; i < 3; i++) {
      orders.push(await paidOrder(h));
      h.clock.advanceMs(60_000);
    }
    for (const o of orders) expect(await state(h, o.orderId)).toBe('awaiting_balance');
    return orders;
  }

  it('FIFO partial release: activates while the real balance fits, notifies customers, reports the rest', async () => {
    const h = await createHarness({ rc: { balanceMinor: 0 } });
    const [a, b, c] = await threeWaiting(h);
    h.rcClient?.setBalance(5280);
    const r = await h.services.rcRelease!.releasePending();
    await h.services.rc?.flush();
    expect(r.status).toBe('ok');
    expect(r.activated.map((x) => x.ref)).toEqual([a?.orderId, b?.orderId]);
    expect(r.currency).toBe('BOB');
    expect(r.activated[0]).toMatchObject({ required: '26.40', rc_order_id: 'rc-fake-1' });
    expect(r.remaining).toEqual([{ ref: c?.orderId, required: '26.40' }]);
    expect(r.balance).toBe('4.80');
    expect(r.shortfall).toBe('21.60');
    expect(await state(h, a!.orderId)).toBe('active');
    expect(await state(h, c!.orderId)).toBe('awaiting_balance');
    // Customer e-mail "licence active" to the contact e-mail confirmed before the QR (here the lead's own
    // address), never the admin mailbox on the new domain; WhatsApp hook (no-op) called.
    const mails = tags(h, 'rc_license_active');
    expect(mails).toHaveLength(2);
    expect(mails[0]?.subject).toBe('Tu licencia ya está activa');
    expect(mails[0]?.text).toContain(`Pedido: ${a!.orderId.slice(-12)}`);
    const contactOf = async (orderId: string) => (await h.repos.orderContacts.get(orderId))?.email;
    expect(mails.map((m) => m.to)).toEqual([await contactOf(a!.orderId), await contactOf(b!.orderId)]);
    expect(mails.map((m) => m.to)).not.toContain('admin@example-customer.test');
    expect(h.waHook?.orderIds).toEqual([a?.orderId, b?.orderId]);
    const done = events(h, 'rc.release.completed');
    expect(done).toHaveLength(1);
    expect(done[0]?.payload.order).toBeNull();
    expect(done[0]?.payload.balance.shortfall).toBe('21.60');
    expect(done[0]?.payload.currency).toBe('BOB');
    expect(JSON.stringify(r)).not.toMatch(/example\.com|example-customer/);

    // Idempotent: a second run activates nothing more and buys nothing twice.
    const again = await h.services.rcRelease!.releasePending();
    expect(again.activated).toEqual([]);
    expect(h.rcClient?.placedOrders).toBe(2);
    expect(h.rcClient?.calls).toHaveLength(2);
  });

  it('concurrent release runs never double-activate', async () => {
    const h = await createHarness({ rc: { balanceMinor: 0 } });
    const orders = await threeWaiting(h);
    h.rcClient?.setBalance(100_00);
    const runs = await Promise.all([
      h.services.rcRelease!.releasePending(),
      h.services.rcRelease!.releasePending(),
      h.services.rcRelease!.releasePending(),
    ]);
    const activated = runs.flatMap((r) => r.activated.map((x) => x.ref)).sort();
    expect(activated).toEqual(orders.map((o) => o.orderId).sort());
    expect(h.rcClient?.calls).toHaveLength(3);
    expect(h.rcClient?.placedOrders).toBe(3);
  });

  it('dry run changes nothing; orders without confirmed data are skipped (FIFO otherwise)', async () => {
    const h = await createHarness({ rc: { balanceMinor: 0 } });
    const noData = await newQuote(h);
    await acceptNotice(h, noData.orderId, noData.quoteId);
    await charge(h, noData.quoteId);
    await payQuote(h, noData.quoteId);
    const ready = await paidOrder(h);
    h.rcClient?.setBalance(100_00);
    const dry = await h.services.rcRelease!.releasePending({ dryRun: true });
    expect(dry.dry_run).toBe(true);
    expect(dry.activated.map((x) => x.ref)).toEqual([ready.orderId]);
    expect(dry.remaining).toEqual([
      { ref: noData.orderId, required: '26.40', blocked: 'data_not_confirmed' },
    ]);
    expect(await state(h, ready.orderId)).toBe('awaiting_balance');
    expect(h.rcClient?.calls).toHaveLength(0);
    const r = await h.services.rcRelease!.releasePending({ maxOrders: 5 });
    expect(r.activated.map((x) => x.ref)).toEqual([ready.orderId]);
  });

  it('balance unreadable → no activation (503-style result)', async () => {
    const h = await createHarness({ rc: { balanceMinor: 0 } });
    const a = await paidOrder(h);
    if (h.rcClient) h.rcClient.unavailable = true;
    const r = await h.services.rcRelease!.releasePending();
    expect(r.status).toBe('rc_unavailable');
    expect(r.remaining).toEqual([{ ref: a.orderId, required: '26.40' }]);
    expect(await state(h, a.orderId)).toBe('awaiting_balance');
  });

  it('board can cancel an awaiting_balance order (refund handled manually)', async () => {
    const h = await createHarness({ rc: { balanceMinor: 0 } });
    const a = await paidOrder(h);
    const o = await h.services.board.decideHeldOrder(a.orderId, 'cancel', 'board:test');
    expect(o.state).toBe('cancelled');
    await expect(h.services.board.decideHeldOrder(a.orderId, 'approve', 'board:test')).rejects.toMatchObject({
      code: 'conflict',
    });
  });
});

describe('Reseller provider low-balance alert and SLA', () => {
  it('low balance: e-mail + webhook at most once per 12 h', async () => {
    const h = await createHarness({ rc: { balanceMinor: 50_00 } });
    await newQuote(h); // available 50.00 − 26.40 = 23.60 < 48.00
    await h.services.rc?.flush();
    expect(tags(h, 'rc_balance_low')).toHaveLength(1);
    expect(events(h, 'rc.balance.low')).toHaveLength(1);
    expect(events(h, 'rc.balance.low')[0]?.payload.balance).toEqual({
      rc_balance: '50.00',
      reserved: '26.40',
      available: '23.60',
      shortfall: '24.40',
      low_threshold: '48.00',
    });
    await newQuote(h);
    h.clock.advanceHours(11);
    await newQuote(h);
    await h.services.rc?.flush();
    expect(tags(h, 'rc_balance_low')).toHaveLength(1);
    h.clock.advanceHours(1);
    await newQuote(h);
    await h.services.rc?.flush();
    expect(tags(h, 'rc_balance_low')).toHaveLength(2);
  });

  it('SLA breach: once per order — finance alert, customer delay notice with refund option, refund_option task', async () => {
    const h = await createHarness({ rc: { balanceMinor: 0 } });
    const a = await paidOrder(h, { handle: 'cliente@example.com' });
    expect((await h.services.rcRelease!.slaCheck()).notified).toEqual([]);
    h.clock.advanceHours(2); // 10:00 La Paz = due
    const first = await h.services.rcRelease!.slaCheck();
    await h.services.rc?.flush();
    expect(first.notified).toEqual([a.orderId]);
    const task = (await h.repos.boardTasks.listOpen()).find((t) => t.kind === 'refund_option');
    expect(task).toMatchObject({ orderId: a.orderId, reason: 'rc_activation_sla_breached' });
    const [delay] = tags(h, 'rc_activation_delay');
    expect(delay?.subject).toBe('Tu licencia está demorando más de lo previsto');
    expect(delay?.text).toMatch(/devolución/);
    // The contact e-mail confirmed before the QR wins; the admin e-mail on the new domain is only a last resort.
    expect(delay?.to).toBe('cliente@example.com');
    expect(tags(h, 'rc_sla_breached')).toHaveLength(1);
    expect(events(h, 'rc.order.sla_breached')).toHaveLength(1);

    h.clock.advanceHours(5);
    expect((await h.services.rcRelease!.slaCheck()).notified).toEqual([]);
    await h.services.rc?.flush();
    expect(tags(h, 'rc_activation_delay')).toHaveLength(1);
    expect((await h.repos.boardTasks.listOpen()).filter((t) => t.kind === 'refund_option')).toHaveLength(1);
    // Nothing moved money: the order still waits for balance.
    expect(await state(h, a.orderId)).toBe('awaiting_balance');
  });
});

describe('Reseller provider reconciliation and hygiene', () => {
  it('finance read summarizes reservations, debits and awaiting totals vs the live balance', async () => {
    const h = await createHarness({ rc: { balanceMinor: 100_00 } });
    await paidOrder(h); // activated: debit 24.00
    await newQuote(h); // reserved 26.40
    h.rcClient?.setBalance(100);
    await paidOrder(h); // awaiting 26.40
    const r = await h.call('finance_supervisor', 'get_wholesaler_reconciliation', {});
    expect(r.ok).toBe(true);
    expect(r.data).toMatchObject({
      currency: 'BOB',
      rc_balance: '1.00',
      balance_source: 'live',
      reserved: '26.40',
      available: '-25.40',
      awaiting_balance: { count: 1, required: '26.40' },
      shortfall: '51.80',
      caps: {
        max_order_usd: '15.00',
        max_day_usd: '25.00',
        fx_rate: '10.00',
        fx_stale: false,
        order_cap: '150.00',
        day_cap: '250.00',
      },
    });
    expect(r.data.ledger).toContainEqual({ kind: 'rc_debit', currency: 'BOB', count: 1, amount: '24.00' });
    expect(r.data.reservations).toContainEqual({ status: 'consumed', count: 1, amount: '26.40' });
    expect((await h.call('sales', 'get_wholesaler_reconciliation', {})).error.code).toBe('forbidden');
  });

  it('logs carry ids, reason codes and amounts only — no e-mails, names, NIT or secrets', async () => {
    const h = await createHarness({ rc: { balanceMinor: 0 } });
    const a = await paidOrder(h, { handle: 'cliente@example.com' });
    h.clock.advanceHours(3);
    await h.services.rcRelease!.slaCheck();
    h.rcClient?.setBalance(100_00);
    await h.services.rcRelease!.releasePending();
    await h.services.rc?.flush();
    const logs = h.logLines.join('\n');
    expect(logs).toContain(a.orderId);
    expect(logs).not.toMatch(
      /cliente@example\.com|finanzas@example\.com|admin@example-customer|EMPRESA FICTICIA/,
    );
  });
});
