import { describe, expect, it } from 'vitest';
import { pendingBalanceNoticeEs } from '../../src/domain/customer-copy.js';
import { quotePage } from '../../src/http/portal-views.js';
import {
  checkUsdCaps,
  defaultLowBalanceUsdMinor,
  quoteUsdEquivalentMinor,
  requiredWithMargin,
  usdToMinor,
  wholesaleCost,
} from '../../src/domain/rc-balance.js';
import {
  createHarness,
  type Harness,
  payQuote,
  TEST_FINANCE_EMAIL,
  TEST_RC_CUSTOMER_ID,
} from '../helpers/harness.js';

/**
 * reseller provider balance gate (docs/reseller-provider-balance.md). Fixture figures: ws-starter costs USD 1.00 per
 * seat-month, ws-standard USD 2.00; margin 5 %; caps USD 150 per order / USD 250 per day; low-balance
 * threshold USD 48. The harness clock starts Tuesday 2026-03-10 08:00 in La Paz (open).
 */

const NOTICE_HOURS =
  'Tu licencia se activa dentro de las 2 horas hábiles siguientes al pago (lunes a viernes y sábados hasta las ' +
  '16:00). Tu factura te llega hoy. ¿Querés continuar?';
const NOTICE_NEXT_DAY =
  'Tu licencia se activa el próximo día hábil antes de las 10:00 (lunes a viernes y sábados hasta las 16:00). ' +
  'Tu factura te llega hoy. ¿Querés continuar?';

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
    term_months: o.termMonths ?? 1,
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
  it('margin math rounds up to the cent', () => {
    expect(requiredWithMargin(200, 5)).toBe(210);
    expect(requiredWithMargin(199, 5)).toBe(209); // 208.95 → 209
    expect(requiredWithMargin(1000, 2.5)).toBe(1025);
    expect(requiredWithMargin(1234, 0)).toBe(1234);
    expect(usdToMinor(150)).toBe(15_000);
    expect(usdToMinor(12.5)).toBe(1250);
  });

  it('cost from the cost table (seat × month), else the quote USD equivalent (fallback_quote)', () => {
    const table = { 'ws-starter': 100 };
    expect(wholesaleCost(table, { sku: 'ws-starter', quantity: 3, termMonths: 12 }, 9999)).toEqual({
      costUsdMinor: 3600,
      costSource: 'cost_table',
    });
    expect(wholesaleCost(table, { sku: 'ws-standard', quantity: 3, termMonths: 12 }, 7992)).toEqual({
      costUsdMinor: 7992,
      costSource: 'fallback_quote',
    });
    expect(wholesaleCost(table, { sku: 'ws-standard', quantity: 1, termMonths: 1 }, null)).toBeNull();
    const base = { amountMinor: 1600, currency: 'BOB', billableUnits: 2 };
    expect(quoteUsdEquivalentMinor({ ...base, listCurrency: 'USD', listUnitPriceMinor: 111, fx: null })).toBe(
      222,
    );
    // BOB list price: charged amount converted back at the table rate (no buffer), rounded up.
    expect(
      quoteUsdEquivalentMinor({
        ...base,
        listCurrency: 'BOB',
        listUnitPriceMinor: 800,
        fx: { from: 'USD', to: 'BOB', rateMicros: '7000000', bufferBps: 250 },
      }),
    ).toBe(229);
    expect(
      quoteUsdEquivalentMinor({ ...base, listCurrency: 'EUR', listUnitPriceMinor: 800, fx: null }),
    ).toBeNull();
  });

  it('caps per order and per day; low-balance default', () => {
    const caps = { maxOrderUsdMinor: 15_000, maxDayUsdMinor: 25_000 };
    expect(checkUsdCaps(15_000, 0, caps)).toEqual({ ok: true });
    expect(checkUsdCaps(15_001, 0, caps)).toEqual({ ok: false, reason: 'rc_order_usd_cap_exceeded' });
    expect(checkUsdCaps(12_600, 12_600, caps)).toEqual({ ok: false, reason: 'rc_day_usd_cap_exceeded' });
    expect(defaultLowBalanceUsdMinor({ 'ws-standard': 600 })).toBe(14_400);
    expect(defaultLowBalanceUsdMinor({})).toBe(10_000);
  });

  it('pending-balance notice: exact text, ETA phrase depends on business hours', () => {
    expect(pendingBalanceNoticeEs('within_business_hours')).toBe(NOTICE_HOURS);
    expect(pendingBalanceNoticeEs('next_business_day')).toBe(NOTICE_NEXT_DAY);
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
    expect(h.invoices.orderIds).toEqual([q.orderId]);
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
    const h = await createHarness({ rc: { balanceUsdMinor: 100_00 } });
    const q = await newQuote(h);
    expect(q.data.fulfillment_mode).toBe('reserved');
    expect(q.data.activation_notice).toBeNull();
    let r = await h.repos.rc.getReservation(q.orderId);
    expect(r).toMatchObject({ amountUsdMinor: 210, status: 'active' });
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
        months: 1,
        planId: 'plan-fx-1',
        customerId: TEST_RC_CUSTOMER_ID,
      },
    ]);
    expect(h.rcClient?.balance).toBe(9800);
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
      amountUsdMinor: 200,
      rcOrderId: 'rc-fake-1',
      detail: 'amount:rc_reported',
    });
    expect(debit?.balanceBeforeUsdMinor).toBe(10_000);
    expect(ledger.find((e) => e.kind === 'balance_snapshot')?.balanceAfterUsdMinor).toBe(9800);
    // Invoice hook at payment confirmation, exactly once.
    expect(h.invoices.orderIds).toEqual([q.orderId]);
    // No finance alert on the happy path.
    expect(h.email.sent.filter((m) => m.tag.startsWith('rc_'))).toEqual([]);

    // A second advance / webhook never buys again.
    await h.services.fulfillment.advance(q.orderId);
    await payQuote(h, q.quoteId);
    expect(h.rcClient?.calls).toHaveLength(1);
    expect(h.invoices.orderIds).toEqual([q.orderId]);
  });

  it('re-checks the real balance before buying: no longer fits → awaiting_balance, no RC call', async () => {
    const h = await createHarness({ rc: { balanceUsdMinor: 10_00 } });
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
    const h = await createHarness({ rc: { balanceUsdMinor: 10_00 } });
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
    const h = await createHarness({ rc: { balanceUsdMinor: 10_00 } });
    const q = await newQuote(h);
    await h.repos.rc.appendLedger(
      {
        id: 'rcl_manual_fixture',
        orderId: q.orderId,
        kind: 'rc_order_attempt',
        amountUsdMinor: 210,
        rcOrderId: null,
        balanceBeforeUsdMinor: null,
        balanceAfterUsdMinor: null,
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
          amountUsdMinor: 1,
          rcOrderId: null,
          balanceBeforeUsdMinor: null,
          balanceAfterUsdMinor: null,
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
    const h = await createHarness({ rc: { balanceUsdMinor: 100 } });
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
    const h = await createHarness({ rc: { balanceUsdMinor: 0 } });
    h.clock.set('2026-03-15T15:00:00.000Z'); // Sunday 11:00 La Paz
    const q = await newQuote(h);
    expect(q.data.activation_notice).toBe(NOTICE_NEXT_DAY);
    expect((await h.repos.rc.getGate(q.orderId))?.eta).toBe('next_business_day');
  });

  it('unreadable RC balance at quote → pending_balance (fail closed), logged as rc_balance_unavailable', async () => {
    const h = await createHarness({ rc: { balanceUsdMinor: 1_000_00 } });
    if (h.rcClient) h.rcClient.unavailable = true;
    const q = await newQuote(h);
    expect(q.data.fulfillment_mode).toBe('pending_balance');
    expect(h.logLines.some((l) => l.includes('rc_balance_unavailable'))).toBe(true);
  });

  it('paid → awaiting_balance at once; finance e-mail + signed webhook payload; invoice hook once; SLA set', async () => {
    const h = await createHarness({ rc: { balanceUsdMinor: 50 } });
    const q = await newQuote(h, { handle: 'cliente@example.com' });
    await acceptNotice(h, q.orderId, q.quoteId);
    expect((await charge(h, q.quoteId)).ok).toBe(true);
    await payQuote(h, q.quoteId); // data not confirmed yet
    await h.services.rc?.flush();
    expect(await state(h, q.orderId)).toBe('awaiting_balance');
    expect(h.rcClient?.calls).toHaveLength(0);
    expect(h.invoices.orderIds).toEqual([q.orderId]);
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
      'Plazo: 1 meses',
      'Costo requerido (incluye margen): USD 2.10 (cost_table)',
      'Saldo RC actual: USD 0.50',
      'Reservado: USD 0.00',
      'Disponible: USD 0.50',
      'Faltante: USD 1.60',
      'Razón social: (pendiente)',
    ])
      expect(mail?.text).toContain(line);
    expect(mail?.text).not.toMatch(/cliente@example\.com|admin@example-customer|\+591|NIT/);

    const [d] = events(h, 'rc.order.awaiting_balance');
    expect(d?.payload).toEqual({
      event: 'rc.order.awaiting_balance',
      delivery_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      occurred_at: expect.any(String),
      order: {
        ref: q.orderId,
        sku: 'ws-starter',
        quantity: 2,
        term_months: 1,
        required_usd: '2.10',
        cost_source: 'cost_table',
        paid_at: gate?.paidAt?.toISOString(),
        sla_due_at: '2026-03-10T14:00:00.000Z',
      },
      balance: {
        rc_balance_usd: '0.50',
        reserved_usd: '0.00',
        available_usd: '0.50',
        shortfall_usd: '1.60',
        low_threshold_usd: '48.00',
      },
      billing_name: null,
    });

    // Data can still be confirmed while waiting; nothing is bought.
    expect((await confirmData(h, q.orderId)).data.state).toBe('awaiting_balance');
    expect(h.rcClient?.calls).toHaveLength(0);
  });

  it('alerts skipped gracefully when the finance e-mail and webhook are not configured', async () => {
    const h = await createHarness({ rc: { balanceUsdMinor: 0, webhook: false, financeAlertEmail: null } });
    const q = await paidOrder(h);
    expect(await state(h, q.orderId)).toBe('awaiting_balance');
    expect(tags(h, 'rc_awaiting_balance')).toEqual([]);
    expect(h.logLines.some((l) => l.includes('OT_FINANCE_ALERT_EMAIL not set'))).toBe(true);
    expect(h.logLines.some((l) => l.includes('finance webhook not configured'))).toBe(true);
  });

  it('the razón social (only) reaches finance alerts once the board recorded it', async () => {
    const h = await createHarness({ rc: { balanceUsdMinor: 10_00 } });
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
    const h = await createHarness({ rc: { balanceUsdMinor: 10_00 } });
    const first = await paidOrder(h, { handle: 'cliente@example.com' });
    const customer = await h.repos.customers.getByLead(first.leadId);
    h.rcClient?.setBalance(0);
    const lead = first.leadId;
    const q = await h.call('sales', 'create_quote', {
      lead_id: lead,
      product_type: 'workspace',
      sku: 'ws-starter',
      quantity: 2,
      term_months: 1,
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
    const h = await createHarness({ rc: { balanceUsdMinor: 1_000_000_00 } });
    const q = await newQuote(h, { sku: 'ws-standard', quantity: 7, termMonths: 12 }); // required USD 176.40
    expect(q.data.order_state).toBe('awaiting_human');
    expect(q.data.hold_reason).toBe('rc_order_usd_cap_exceeded');
    expect(await h.repos.rc.getGate(q.orderId)).toBeNull();
    const tasks = await h.repos.boardTasks.listOpen();
    expect(tasks.some((t) => t.orderId === q.orderId && t.kind === 'cap_review')).toBe(true);
  });

  it('over the daily USD cap (La Paz day) → held; the next day fits again', async () => {
    const h = await createHarness({ rc: { balanceUsdMinor: 1_000_000_00 } });
    const a = await newQuote(h, { sku: 'ws-standard', quantity: 5, termMonths: 12 }); // USD 126.00
    expect(a.data.fulfillment_mode).toBe('reserved');
    const b = await newQuote(h, { sku: 'ws-standard', quantity: 5, termMonths: 12 });
    expect(b.data.hold_reason).toBe('rc_day_usd_cap_exceeded');
    h.clock.advanceHours(24);
    const c = await newQuote(h, { sku: 'ws-standard', quantity: 5, termMonths: 12 });
    expect(c.data.fulfillment_mode).toBe('reserved');
  });

  it('pending-balance orders count toward the day cap too', async () => {
    const h = await createHarness({ rc: { balanceUsdMinor: 0 } });
    const a = await newQuote(h, { sku: 'ws-standard', quantity: 5, termMonths: 12 });
    expect(a.data.fulfillment_mode).toBe('pending_balance');
    const b = await newQuote(h, { sku: 'ws-standard', quantity: 5, termMonths: 12 });
    expect(b.data.hold_reason).toBe('rc_day_usd_cap_exceeded');
  });
});

describe('RC gate: reservations are race-safe and expire', () => {
  it('two concurrent quotes cannot both reserve the last dollars', async () => {
    const h = await createHarness({ rc: { balanceUsdMinor: 300 } });
    const quotes = await Promise.all([newQuote(h), newQuote(h), newQuote(h)]);
    const modes = quotes.map((q) => q.data.fulfillment_mode).sort();
    expect(modes).toEqual(['pending_balance', 'pending_balance', 'reserved']);
    expect(await h.repos.rc.sumActiveReservations(h.clock.now())).toBe(210);
  });

  it('an expired reservation is released (ledger) and frees the balance for the next quote', async () => {
    const h = await createHarness({ rc: { balanceUsdMinor: 300 } });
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
    expect(release).toMatchObject({ amountUsdMinor: 210, detail: 'expired' });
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
    const h = await createHarness({ rc: { balanceUsdMinor: 0 } });
    const [a, b, c] = await threeWaiting(h);
    h.rcClient?.setBalance(450);
    const r = await h.services.rcRelease!.releasePending();
    await h.services.rc?.flush();
    expect(r.status).toBe('ok');
    expect(r.activated.map((x) => x.ref)).toEqual([a?.orderId, b?.orderId]);
    expect(r.activated[0]).toMatchObject({ required_usd: '2.10', rc_order_id: 'rc-fake-1' });
    expect(r.remaining).toEqual([{ ref: c?.orderId, required_usd: '2.10' }]);
    expect(r.balance_usd).toBe('0.50');
    expect(r.shortfall_usd).toBe('1.60');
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
    expect(done[0]?.payload.balance.shortfall_usd).toBe('1.60');
    expect(JSON.stringify(r)).not.toMatch(/example\.com|example-customer/);

    // Idempotent: a second run activates nothing more and buys nothing twice.
    const again = await h.services.rcRelease!.releasePending();
    expect(again.activated).toEqual([]);
    expect(h.rcClient?.placedOrders).toBe(2);
    expect(h.rcClient?.calls).toHaveLength(2);
  });

  it('concurrent release runs never double-activate', async () => {
    const h = await createHarness({ rc: { balanceUsdMinor: 0 } });
    const orders = await threeWaiting(h);
    h.rcClient?.setBalance(10_00);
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
    const h = await createHarness({ rc: { balanceUsdMinor: 0 } });
    const noData = await newQuote(h);
    await acceptNotice(h, noData.orderId, noData.quoteId);
    await charge(h, noData.quoteId);
    await payQuote(h, noData.quoteId);
    const ready = await paidOrder(h);
    h.rcClient?.setBalance(10_00);
    const dry = await h.services.rcRelease!.releasePending({ dryRun: true });
    expect(dry.dry_run).toBe(true);
    expect(dry.activated.map((x) => x.ref)).toEqual([ready.orderId]);
    expect(dry.remaining).toEqual([
      { ref: noData.orderId, required_usd: '2.10', blocked: 'data_not_confirmed' },
    ]);
    expect(await state(h, ready.orderId)).toBe('awaiting_balance');
    expect(h.rcClient?.calls).toHaveLength(0);
    const r = await h.services.rcRelease!.releasePending({ maxOrders: 5 });
    expect(r.activated.map((x) => x.ref)).toEqual([ready.orderId]);
  });

  it('balance unreadable → no activation (503-style result)', async () => {
    const h = await createHarness({ rc: { balanceUsdMinor: 0 } });
    const a = await paidOrder(h);
    if (h.rcClient) h.rcClient.unavailable = true;
    const r = await h.services.rcRelease!.releasePending();
    expect(r.status).toBe('rc_unavailable');
    expect(r.remaining).toEqual([{ ref: a.orderId, required_usd: '2.10' }]);
    expect(await state(h, a.orderId)).toBe('awaiting_balance');
  });

  it('board can cancel an awaiting_balance order (refund handled manually)', async () => {
    const h = await createHarness({ rc: { balanceUsdMinor: 0 } });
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
    const h = await createHarness({ rc: { balanceUsdMinor: 50_00 } });
    await newQuote(h); // available 50.00 − 2.10 = 47.90 < 48.00
    await h.services.rc?.flush();
    expect(tags(h, 'rc_balance_low')).toHaveLength(1);
    expect(events(h, 'rc.balance.low')).toHaveLength(1);
    expect(events(h, 'rc.balance.low')[0]?.payload.balance).toEqual({
      rc_balance_usd: '50.00',
      reserved_usd: '2.10',
      available_usd: '47.90',
      shortfall_usd: '0.10',
      low_threshold_usd: '48.00',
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
    const h = await createHarness({ rc: { balanceUsdMinor: 0 } });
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
    const h = await createHarness({ rc: { balanceUsdMinor: 10_00 } });
    await paidOrder(h); // activated: debit 2.00
    await newQuote(h); // reserved 2.10
    h.rcClient?.setBalance(100);
    await paidOrder(h); // awaiting 2.10
    const r = await h.call('finance_supervisor', 'get_wholesaler_reconciliation', {});
    expect(r.ok).toBe(true);
    expect(r.data).toMatchObject({
      rc_balance_usd: '1.00',
      balance_source: 'live',
      reserved_usd: '2.10',
      available_usd: '-1.10',
      awaiting_balance: { count: 1, required_usd: '2.10' },
      shortfall_usd: '3.20',
    });
    expect(r.data.ledger).toContainEqual({ kind: 'rc_debit', count: 1, usd: '2.00' });
    expect(r.data.reservations).toContainEqual({ status: 'consumed', count: 1, usd: '2.10' });
    expect((await h.call('sales', 'get_wholesaler_reconciliation', {})).error.code).toBe('forbidden');
  });

  it('logs carry ids, reason codes and amounts only — no e-mails, names, NIT or secrets', async () => {
    const h = await createHarness({ rc: { balanceUsdMinor: 0 } });
    const a = await paidOrder(h, { handle: 'cliente@example.com' });
    h.clock.advanceHours(3);
    await h.services.rcRelease!.slaCheck();
    h.rcClient?.setBalance(10_00);
    await h.services.rcRelease!.releasePending();
    await h.services.rc?.flush();
    const logs = h.logLines.join('\n');
    expect(logs).toContain(a.orderId);
    expect(logs).not.toMatch(
      /cliente@example\.com|finanzas@example\.com|admin@example-customer|EMPRESA FICTICIA/,
    );
  });
});
