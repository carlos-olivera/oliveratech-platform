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
  createHarness,
  type Harness,
  invoiceTrail,
  payQuote,
  TEST_FINANCE_EMAIL,
  TEST_RC_CUSTOMER_ID,
} from '../helpers/harness.js';

/**
 * reseller provider balance gate (docs/reseller-provider-balance.md). The RC account currency is BOB. Fixture figures
 * (fictitious): ws-starter costs Bs 1.00 per seat-month, ws-standard Bs 2.00; margin 5 %; workspace is sold
 * for 12 months only, so the default quote (ws-starter × 2 × 12) costs Bs 24.00 and requires Bs 25.20; caps
 * USD 15 per order / USD 25 per day = Bs 150.00 / Bs 250.00 at the seeded rate 10.00; low-balance threshold
 * Bs 48. The harness clock starts Tuesday 2026-03-10 08:00 in La Paz (open).
 */

// No invoicing configured here (INVOICE_REQUIRE_BILLING_IDENTITY off, no identity recorded): the invoice is
// still owed, so the notice carries the invoice sentence. The "sin factura" variant: rc-invoicing.test.ts.
const NOTICE_HOURS =
  'Tu licencia se activa dentro de las 2 horas hábiles siguientes al pago (lunes a viernes y sábados hasta las ' +
  '16:00). Tu factura está siendo emitida, te llega por correo apenas la emita nuestro proveedor. ¿Querés continuar?';
const NOTICE_NEXT_DAY =
  'Tu licencia se activa el próximo día hábil antes de las 10:00 (lunes a viernes y sábados hasta las 16:00). ' +
  'Tu factura está siendo emitida, te llega por correo apenas la emita nuestro proveedor. ¿Querés continuar?';
const NOTICE_HOURS_SIN_FACTURA =
  'Tu licencia se activa dentro de las 2 horas hábiles siguientes al pago (lunes a viernes y sábados hasta las ' +
  '16:00). ¿Querés continuar?';
const NOTICE_NEXT_DAY_SIN_FACTURA =
  'Tu licencia se activa el próximo día hábil antes de las 10:00 (lunes a viernes y sábados hasta las 16:00). ' +
  '¿Querés continuar?';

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
  }
  return {
    leadId: lead.data.lead_id as string,
    orderId: q.data.order_id as string,
    quoteId: q.data.quote.quote_id as string,
    data: q.data,
  };
}

const charge = (h: Harness, quoteId: string) => h.call('sales', 'issue_charge', { quote_id: quoteId });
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

describe('RC gate: pure rules', () => {
  it('margin math rounds up to the centavo', () => {
    expect(requiredWithMargin(200, 5)).toBe(210);
    expect(requiredWithMargin(199, 5)).toBe(209); // 208.95 → 209
    expect(requiredWithMargin(1000, 2.5)).toBe(1025);
    expect(requiredWithMargin(1234, 0)).toBe(1234);
    expect(amountToMinor(300)).toBe(30_000);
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
    const rate = 12_050_000n;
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
    // Charged in USD: × 10.00, rounded up (222 × 10.00 = 2675.1 → 2676).
    expect(quoteAccountEquivalentMinor({ ...base, currency: 'USD', amountMinor: 222 }, 'BOB', rate)).toBe(
      2676,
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

  it('caps per order and per day (account currency); low-balance default', () => {
    const caps = { maxOrderMinor: 361_500, maxDayMinor: 1_205_000 };
    expect(checkCaps(361_500, 0, caps)).toEqual({ ok: true });
    expect(checkCaps(361_501, 0, caps)).toEqual({ ok: false, reason: 'rc_order_usd_cap_exceeded' });
    expect(checkCaps(100_000, 905_001, caps)).toEqual({ ok: false, reason: 'rc_day_usd_cap_exceeded' });
    expect(defaultLowBalanceMinor({ 'ws-standard': 600 }, 12_050_000n)).toBe(14_400);
    expect(defaultLowBalanceMinor({ 'ws-standard': { new: 600, renewal: 500 } }, 12_050_000n)).toBe(14_400);
    // No ws-standard entry: USD 100 at the rate (Bs 1205.00).
    expect(defaultLowBalanceMinor({}, 12_050_000n)).toBe(120_500);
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

describe('RC gate disabled (OT_RC_ENABLED=false): previous behaviour', () => {
  it('no gate fields, no RC rows, provisioning through the configured wholesaler; invoice hook once', async () => {
    const h = await createHarness();
    expect(h.services.rc).toBeNull();
    const q = await newQuote(h);
    expect(q.data).not.toHaveProperty('fulfillment_mode');
    expect(q.data.next_step).toMatch(/accept_quote_terms before issue_charge/);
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

describe('RC gate: fits path (reservation → automatic activation)', () => {
  it('reserves at quote, pins at payment, buys once at RC, consumes the reservation and writes the ledger', async () => {
    const h = await createHarness({ rc: { balanceMinor: 100_00 } });
    const q = await newQuote(h);
    expect(q.data.fulfillment_mode).toBe('reserved');
    expect(q.data.activation_notice).toBeNull();
    let r = await h.repos.rc.getReservation(q.orderId);
    expect(r).toMatchObject({ amountMinor: 2520, status: 'active' });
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
    // No finance alert on the happy path.
    expect(h.email.sent.filter((m) => m.tag.startsWith('rc_'))).toEqual([]);

    // A second advance / webhook never buys again.
    await h.services.fulfillment.advance(q.orderId);
    await payQuote(h, q.quoteId);
    expect(h.rcClient?.calls).toHaveLength(1);
    expect(await invoiceTrail(h, q.quoteId)).toEqual({ jobs: 0, tasks: 1 });
  });

  it('re-checks the real balance before buying: no longer fits → awaiting_balance, no RC call', async () => {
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

  it('RC refuses the order → failed + provisioning_failure task, reservation released, rc_debit_failed', async () => {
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

  it('an order with an RC attempt already recorded is never bought again (held for humans)', async () => {
    const h = await createHarness({ rc: { balanceMinor: 100_00 } });
    const q = await newQuote(h);
    await h.repos.rc.appendLedger(
      {
        id: 'rcl_manual_fixture',
        orderId: q.orderId,
        kind: 'rc_order_attempt',
        currency: 'BOB',
        amountMinor: 2520,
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

describe('RC gate: pending-balance path', () => {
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

  it('unreadable RC balance at quote → pending_balance (fail closed), logged as rc_balance_unavailable', async () => {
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
      'Costo requerido (incluye margen): BOB 25.20 (≈ USD 2.09) (cost_table)',
      'Saldo RC actual: BOB 0.50 (≈ USD 0.04)',
      'Reservado: BOB 0.00 (≈ USD 0.00)',
      'Disponible: BOB 0.50 (≈ USD 0.04)',
      'Faltante: BOB 24.70 (≈ USD 2.04)',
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
        required: '25.20',
        cost_source: 'cost_table',
        paid_at: gate?.paidAt?.toISOString(),
        sla_due_at: '2026-03-10T14:00:00.000Z',
      },
      balance: {
        rc_balance: '0.50',
        reserved: '0.00',
        available: '0.50',
        shortfall: '24.70',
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

describe('RC gate: "Mi cuenta" renewal quotes', () => {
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

describe('RC gate: caps (never auto-buy outside them)', () => {
  it('over the per-order USD cap → awaiting_human + cap_review, no reservation', async () => {
    const h = await createHarness({ rc: { balanceMinor: 1_000_000_00 } });
    const q = await newQuote(h, { sku: 'ws-standard', quantity: 9, termMonths: 12 }); // Bs 226.80 > Bs 150.00
    expect(q.data.order_state).toBe('awaiting_human');
    expect(q.data.hold_reason).toBe('rc_order_usd_cap_exceeded');
    expect(await h.repos.rc.getGate(q.orderId)).toBeNull();
    const tasks = await h.repos.boardTasks.listOpen();
    expect(tasks.some((t) => t.orderId === q.orderId && t.kind === 'cap_review')).toBe(true);
  });

  it('over the daily USD cap (La Paz day) → held; the next day fits again', async () => {
    const h = await createHarness({ rc: { balanceMinor: 1_000_000_00 } });
    const a = await newQuote(h, { sku: 'ws-standard', quantity: 7, termMonths: 12 }); // Bs 176.40 ≤ Bs 150.00
    expect(a.data.fulfillment_mode).toBe('reserved');
    const b = await newQuote(h, { sku: 'ws-standard', quantity: 7, termMonths: 12 });
    expect(b.data.hold_reason).toBe('rc_day_usd_cap_exceeded');
    h.clock.advanceHours(24);
    const c = await newQuote(h, { sku: 'ws-standard', quantity: 7, termMonths: 12 });
    expect(c.data.fulfillment_mode).toBe('reserved');
  });

  it('pending-balance orders count toward the day cap too', async () => {
    const h = await createHarness({ rc: { balanceMinor: 0 } });
    const a = await newQuote(h, { sku: 'ws-standard', quantity: 7, termMonths: 12 });
    expect(a.data.fulfillment_mode).toBe('pending_balance');
    const b = await newQuote(h, { sku: 'ws-standard', quantity: 7, termMonths: 12 });
    expect(b.data.hold_reason).toBe('rc_day_usd_cap_exceeded');
  });
});

describe('RC gate: reservations are race-safe and expire', () => {
  it('two concurrent quotes cannot both reserve the last dollars', async () => {
    const h = await createHarness({ rc: { balanceMinor: 30_00 } });
    const quotes = await Promise.all([newQuote(h), newQuote(h), newQuote(h)]);
    const modes = quotes.map((q) => q.data.fulfillment_mode).sort();
    expect(modes).toEqual(['pending_balance', 'pending_balance', 'reserved']);
    expect(await h.repos.rc.sumActiveReservations(h.clock.now())).toBe(2520);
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
    expect(release).toMatchObject({ amountMinor: 2520, detail: 'expired' });
    expect((await h.repos.rc.getGate(a.orderId))?.releasedAt).not.toBeNull();
  });
});

describe('RC release (finance)', () => {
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
    h.rcClient?.setBalance(5040);
    const r = await h.services.rcRelease!.releasePending();
    await h.services.rc?.flush();
    expect(r.status).toBe('ok');
    expect(r.activated.map((x) => x.ref)).toEqual([a?.orderId, b?.orderId]);
    expect(r.currency).toBe('BOB');
    expect(r.activated[0]).toMatchObject({ required: '25.20', rc_order_id: 'rc-fake-1' });
    expect(r.remaining).toEqual([{ ref: c?.orderId, required: '25.20' }]);
    expect(r.balance).toBe('2.40');
    expect(r.shortfall).toBe('22.80');
    expect(await state(h, a!.orderId)).toBe('active');
    expect(await state(h, c!.orderId)).toBe('awaiting_balance');
    // Customer e-mail "licence active" to the e-mail on file; WhatsApp hook (no-op) called.
    const mails = tags(h, 'rc_license_active');
    expect(mails).toHaveLength(2);
    expect(mails[0]?.subject).toBe('Tu licencia ya está activa');
    expect(mails[0]?.text).toContain(`Pedido: ${a!.orderId.slice(-12)}`);
    expect(mails.map((m) => m.to)).toEqual(['admin@example-customer.test', 'admin@example-customer.test']);
    expect(h.waHook?.orderIds).toEqual([a?.orderId, b?.orderId]);
    const done = events(h, 'rc.release.completed');
    expect(done).toHaveLength(1);
    expect(done[0]?.payload.order).toBeNull();
    expect(done[0]?.payload.balance.shortfall).toBe('22.80');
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
      { ref: noData.orderId, required: '25.20', blocked: 'data_not_confirmed' },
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
    expect(r.remaining).toEqual([{ ref: a.orderId, required: '25.20' }]);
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

describe('RC low-balance alert and SLA', () => {
  it('low balance: e-mail + webhook at most once per 12 h', async () => {
    const h = await createHarness({ rc: { balanceMinor: 50_00 } });
    await newQuote(h); // available 50.00 − 25.20 = 24.80 < 48.00
    await h.services.rc?.flush();
    expect(tags(h, 'rc_balance_low')).toHaveLength(1);
    expect(events(h, 'rc.balance.low')).toHaveLength(1);
    expect(events(h, 'rc.balance.low')[0]?.payload.balance).toEqual({
      rc_balance: '50.00',
      reserved: '25.20',
      available: '24.80',
      shortfall: '23.20',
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
    // The verified address on file wins (the admin e-mail confirmed in writing), not the unverified lead handle.
    expect(delay?.to).toBe('admin@example-customer.test');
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

describe('RC reconciliation and hygiene', () => {
  it('finance read summarizes reservations, debits and awaiting totals vs the live balance', async () => {
    const h = await createHarness({ rc: { balanceMinor: 100_00 } });
    await paidOrder(h); // activated: debit 24.00
    await newQuote(h); // reserved 25.20
    h.rcClient?.setBalance(100);
    await paidOrder(h); // awaiting 25.20
    const r = await h.call('finance_supervisor', 'get_wholesaler_reconciliation', {});
    expect(r.ok).toBe(true);
    expect(r.data).toMatchObject({
      currency: 'BOB',
      rc_balance: '1.00',
      balance_source: 'live',
      reserved: '25.20',
      available: '-24.20',
      awaiting_balance: { count: 1, required: '25.20' },
      shortfall: '49.40',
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
    expect(r.data.reservations).toContainEqual({ status: 'consumed', count: 1, amount: '25.20' });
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
