import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpResellerProviderClient } from '../../src/adapters/reseller-provider/http-client.js';
import { addMonthsLaPaz } from '../../src/domain/accounts.js';
import { ManualClock } from '../../src/domain/clock.js';
import { createLogger } from '../../src/observability/logger.js';
import { createHarness, type Harness, paidCustomer, payQuote, quoteAndCharge } from '../helpers/harness.js';

/**
 * Renewals are never provisioned automatically (workspace, annual and monthly alike): a paid renewal is held
 * for a person (`awaiting_human`, `renewal_requires_manual`, one board task), its wholesaler reservation is
 * released, the invoice job of the payment stands, and the board completes it after renewing at the reseller
 * provider panel (`pnpm board subscription-apply-order` = `applyPaidOrder(id, { force: true })`).
 * All figures are fictitious.
 */

const HANDLE = 'cliente@example.com';
const DATA = { domain: 'example-customer.test', adminEmail: 'admin@example-customer.test' };

/** Open board tasks of the order other than invoicing ones (the invoice side is unchanged by the hold). */
const tasks = async (h: Harness, orderId: string) =>
  (await h.repos.boardTasks.listOpen()).filter((t) => t.orderId === orderId && t.kind !== 'invoice_due');

/** A paid customer (first purchase), then a renewal quoted, accepted and charged through the money path. */
async function chargedRenewal(h: Harness, o: { termMonths?: number } = {}) {
  const first = await paidCustomer(h, { handle: HANDLE, termMonths: o.termMonths ?? 12 });
  const r = await quoteAndCharge(h, {
    lead: { channel: 'email', handle: HANDLE },
    operation: 'renewal',
    termMonths: o.termMonths ?? 12,
  });
  return { first, ...r };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('paid renewal → held for a person (no wholesaler call)', () => {
  it('annual renewal: awaiting_human + ONE task, no provider call, invoice job written, manual completion extends', async () => {
    const h = await createHarness({ invoicing: {} });
    const r = await chargedRenewal(h);
    expect(r.charge.ok).toBe(true);
    await payQuote(h, r.quoteId);

    const order = (await h.repos.orders.get(r.orderId))!;
    expect(order).toMatchObject({
      operation: 'renewal',
      state: 'awaiting_human',
      holdReason: 'renewal_requires_manual',
    });
    const t = await tasks(h, r.orderId);
    expect(t.map((x) => [x.kind, x.reason])).toEqual([['account_review', 'renewal_requires_manual']]);
    expect(h.wholesaler.calls).toEqual([]);
    // Invoicing at payment is untouched: the job was written in the payment transaction.
    const charge = (await h.repos.charges.getByQuote(r.quoteId))!;
    expect(charge.status).toBe('paid');
    expect(await h.repos.invoiceJobs.listForCharge(charge.id)).toHaveLength(1);
    // The account step records the held order; the subscription is not extended yet.
    expect((await h.repos.orderLinks.get(r.orderId))?.effect).toBe('held_for_review');
    const sub = (await h.repos.subscriptions.get(r.first.subscription!.id))!;
    expect(sub.lastRenewalOrderId).toBeNull();

    // Data confirmation, advance and the stalled sweep never move it nor duplicate the task.
    const confirm = await h.call('sales', 'confirm_provisioning_data', {
      order_id: r.orderId,
      values: DATA,
      read_back_values: DATA,
    });
    expect(confirm.ok).toBe(false);
    await h.services.fulfillment.advance(r.orderId);
    h.clock.advanceHours(2);
    await h.services.fulfillment.resumeStalled({ olderThanMs: 0 });
    expect((await h.repos.orders.get(r.orderId))!.state).toBe('awaiting_human');
    expect(await tasks(h, r.orderId)).toHaveLength(1);
    expect(h.wholesaler.calls).toEqual([]);

    // Manual completion: renewed at the provider panel, then `pnpm board subscription-apply-order`.
    const applied = await h.services.accounts.applyPaidOrder(r.orderId, { force: true });
    expect(applied).toMatchObject({ effect: 'subscription_extended', subscriptionId: sub.id });
    const after = (await h.repos.subscriptions.get(sub.id))!;
    expect(after.lastRenewalOrderId).toBe(r.orderId);
    expect(after.expiresAt.toISOString()).toBe(addMonthsLaPaz(sub.expiresAt, 12).toISOString());
    // Idempotent: a second run changes nothing.
    expect(await h.services.accounts.applyPaidOrder(r.orderId, { force: true })).toMatchObject({
      duplicate: true,
    });
  });

  it('monthly renewal (flag on): held the same way; manual completion extends by 1 month', async () => {
    const h = await createHarness({ workspaceMonthly: true });
    const r = await chargedRenewal(h, { termMonths: 1 });
    await payQuote(h, r.quoteId);
    expect((await h.repos.orders.get(r.orderId))!.holdReason).toBe('renewal_requires_manual');
    expect(h.wholesaler.calls).toEqual([]);
    const sub = (await h.repos.subscriptions.get(r.first.subscription!.id))!;
    expect(sub.termMonths).toBe(1);
    await h.services.accounts.applyPaidOrder(r.orderId, { force: true });
    const after = (await h.repos.subscriptions.get(sub.id))!;
    expect(after.expiresAt.toISOString()).toBe(addMonthsLaPaz(sub.expiresAt, 1).toISOString());
  });

  it('the customer still gets the payment confirmation', async () => {
    const h = await createHarness();
    const r = await chargedRenewal(h);
    await payQuote(h, r.quoteId);
    const confirmations = h.channels.delivered.filter((m) =>
      m.body.includes(`Pago confirmado para tu pedido ${r.orderId}`),
    );
    expect(confirmations).toHaveLength(1);
  });
});

describe('paid renewal with the wholesaler balance gate (fake reseller provider)', () => {
  const rcHarness = (balanceMinor: number) => createHarness({ rc: { balanceMinor } });

  it('reserved at quote → released at payment (ledger row), gate stops counting, no provider call', async () => {
    const h = await rcHarness(1_000_000);
    const r = await chargedRenewal(h);
    const gate = await h.repos.rc.getGate(r.orderId);
    expect(gate?.mode).toBe('reserved');
    expect((await h.repos.rc.getReservation(r.orderId))?.status).toBe('active');
    const callsBefore = h.rcClient!.calls.length;
    await payQuote(h, r.quoteId);
    await h.services.rc?.flush();

    expect((await h.repos.orders.get(r.orderId))!.state).toBe('awaiting_human');
    expect(await tasks(h, r.orderId)).toHaveLength(1);
    expect(h.rcClient!.calls.length).toBe(callsBefore);
    expect((await h.repos.rc.getReservation(r.orderId))?.status).toBe('released');
    expect((await h.repos.rc.getGate(r.orderId))?.releasedAt).not.toBeNull();
    // Only the first purchase (paid, data not confirmed) still holds a reservation.
    expect(await h.repos.rc.sumActiveReservations(h.clock.now(), r.first.orderId)).toBe(0);
    const ledger = await h.repos.rc.listLedgerForOrder(r.orderId);
    expect(ledger.map((l) => [l.kind, l.detail])).toContainEqual([
      'reservation_release',
      'held:renewal_requires_manual',
    ]);
    expect(ledger.some((l) => l.kind === 'rc_order_attempt')).toBe(false);
  });

  it('an order paid before this guard (paid, pinned reservation) is held on the next advance; pin released', async () => {
    const h = await rcHarness(1_000_000);
    const r = await chargedRenewal(h);
    // Simulates the previous code path at payment: reservation pinned, order left in `paid`.
    const spy = vi.spyOn(h.services.fulfillment, 'requiresManualRenewal').mockReturnValue(false);
    vi.spyOn(h.services.fulfillment, 'advance').mockImplementation(
      async (id) => (await h.repos.orders.get(id))!,
    );
    await payQuote(h, r.quoteId);
    expect((await h.repos.orders.get(r.orderId))!.state).toBe('paid');
    expect((await h.repos.rc.getReservation(r.orderId))?.expiresAt).toBeNull();
    vi.restoreAllMocks();
    expect(spy).toHaveBeenCalled();

    const confirm = await h.call('sales', 'confirm_provisioning_data', {
      order_id: r.orderId,
      values: DATA,
      read_back_values: DATA,
    });
    expect(confirm.data.state).toBe('awaiting_human');
    expect((await h.repos.orders.get(r.orderId))!.holdReason).toBe('renewal_requires_manual');
    expect((await h.repos.rc.getReservation(r.orderId))?.status).toBe('released');
    expect(await h.repos.rc.sumActiveReservations(h.clock.now(), r.first.orderId)).toBe(0);
    expect(await tasks(h, r.orderId)).toHaveLength(1);
    expect(h.rcClient!.placedOrders).toBe(0);
  });

  it('an awaiting_balance renewal is held by the finance release run, never activated', async () => {
    const h = await rcHarness(1_000_000);
    const first = await paidCustomer(h, { handle: HANDLE });
    h.rcClient!.setBalance(0);
    const r = await quoteAndCharge(h, { lead: { channel: 'email', handle: HANDLE }, operation: 'renewal' });
    expect(first.orderId).not.toBe(r.orderId);
    // pending_balance at quote: the QR needs the accepted activation notice first.
    expect(r.charge.ok).toBe(false);
    const order = (await h.repos.orders.get(r.orderId))!;
    expect(
      (
        await h.call('sales', 'accept_activation_notice', {
          order_id: order.id,
          quote_id: order.currentQuoteId,
          accepted: true,
        })
      ).ok,
    ).toBe(true);
    expect((await h.call('sales', 'issue_charge', { quote_id: order.currentQuoteId })).ok).toBe(true);
    expect((await h.repos.rc.getGate(order.id))?.mode).toBe('pending_balance');
    await h.call('sales', 'confirm_provisioning_data', {
      order_id: order.id,
      values: DATA,
      read_back_values: DATA,
    });
    // Simulates the previous code path: paid → awaiting_balance.
    vi.spyOn(h.services.fulfillment, 'requiresManualRenewal').mockReturnValue(false);
    await payQuote(h, order.currentQuoteId!);
    await h.services.rc?.flush();
    expect((await h.repos.orders.get(order.id))!.state).toBe('awaiting_balance');
    vi.restoreAllMocks();

    h.rcClient!.setBalance(1_000_000);
    const dry = await h.services.rcRelease!.releasePending({ dryRun: true });
    expect(dry.held).toEqual([{ ref: order.id, reason: 'renewal_requires_manual' }]);
    expect((await h.repos.orders.get(order.id))!.state).toBe('awaiting_balance');
    const run = await h.services.rcRelease!.releasePending();
    expect(run.activated).toEqual([]);
    expect(run.held).toEqual([{ ref: order.id, reason: 'renewal_requires_manual' }]);
    expect((await h.repos.orders.get(order.id))!).toMatchObject({
      state: 'awaiting_human',
      holdReason: 'renewal_requires_manual',
    });
    expect((await h.repos.rc.getGate(order.id))?.releasedAt).not.toBeNull();
    expect(await tasks(h, order.id)).toHaveLength(1);
    expect(h.rcClient!.placedOrders).toBe(0);
    // A second run finds nothing to do.
    expect((await h.services.rcRelease!.releasePending()).held).toEqual([]);
  });
});

describe('first month of the monthly plan: a normal new order (flag on)', () => {
  it('end to end through the HTTP adapter (fake fetch): months=1, auto-renew=false, 1-month subscription', async () => {
    const calls: Array<{ url: string; body: string }> = [];
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), body: String(init?.body ?? '') });
      const body = String(url).includes('/add.json')
        ? { entityid: '5151', actionstatus: 'Success' }
        : { sellingcurrencysymbol: 'BOB', sellingcurrencybalance: 50_000, sellingcurrencylockedbalance: 0 };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    const port = new HttpResellerProviderClient({
      baseUrl: 'https://rc-proxy.example.bo/',
      authUserId: '123456',
      apiKey: 'rc-api-key-fixture-not-real-000',
      region: 'gbl',
      logger: createLogger({ level: 'error', sink: () => undefined }),
      fetchImpl,
    });
    // 31 January (La Paz): one month later is the last day of February.
    const h = await createHarness({
      workspaceMonthly: true,
      rc: { port },
      clock: new ManualClock('2026-01-31T15:00:00.000Z'),
    });
    const r = await quoteAndCharge(h, {
      lead: { channel: 'email', handle: HANDLE },
      termMonths: 1,
      quantity: 2,
    });
    expect(r.charge.ok).toBe(true);
    const quote = (await h.repos.quotes.get(r.quoteId))!;
    expect(quote).toMatchObject({ termMonths: 1, billableUnits: 2 });
    // The fixture cost table has no `monthly`: the gate costs the order with the quote amount.
    expect((await h.repos.rc.getGate(r.orderId))?.costSource).toBe('fallback_quote');
    await h.call('sales', 'confirm_provisioning_data', {
      order_id: r.orderId,
      values: DATA,
      read_back_values: DATA,
    });
    await payQuote(h, r.quoteId);
    await h.services.rc?.flush();

    expect((await h.repos.orders.get(r.orderId))!.state).toBe('active');
    const adds = calls.filter((c) => c.url.endsWith('/add.json'));
    expect(adds).toHaveLength(1);
    const form = new URLSearchParams(adds[0]!.body);
    expect(form.get('months')).toBe('1');
    expect(form.get('auto-renew')).toBe('false');
    expect(form.get('invoice-option')).toBe('NoInvoice');
    expect(form.get('no-of-accounts')).toBe('2');

    const customer = (await h.repos.customers.getByLead(r.leadId))!;
    const [sub] = await h.repos.subscriptions.listForCustomer(customer.id);
    expect(sub).toMatchObject({ termMonths: 1, seats: 2, autoRenew: false });
    expect(sub!.expiresAt.toISOString()).toBe(addMonthsLaPaz(sub!.startsAt, 1).toISOString());
    expect(sub!.expiresAt.toISOString().slice(0, 10)).toBe('2026-02-28');
  });
});
