import { describe, expect, it } from 'vitest';
import type { InvoicingSettings } from '../../src/application/context.js';
import {
  createHarness,
  type Harness,
  invoiceTrail,
  kaiaWebhook,
  paidData,
  payQuote,
} from '../helpers/harness.js';
import { TEST_BOB_PRICES } from '../helpers/invoicing.js';

/**
 * reseller provider balance gate × SIAT invoicing (docs/reseller-provider-balance.md §7): the tax invoice is enqueued in
 * the payment transaction, once per charge, in both gate paths (reserved → activation, pending_balance →
 * awaiting_balance), never at activation; "sin factura" enqueues nothing and the gate flow is unchanged.
 * Fixture figures are fictitious (see rc-balance.test.ts): the default quote requires Bs 25.20 at RC.
 */

const SIN_FACTURA = { invoice_requested: false } as const;
const NIT_BUYER = {
  document_type: 'NIT',
  document_number: '1000000010',
  legal_name: 'Empresa Cliente Ficticia S.R.L.',
  invoice_email: 'cliente@example.com',
} as const;

const H = (balanceMinor: number, invoicing: Partial<InvoicingSettings> | null = {}) =>
  createHarness({
    rc: { balanceMinor },
    prices: TEST_BOB_PRICES,
    ...(invoicing ? { invoicing } : {}),
  });

let seq = 0;
/** Quote → terms → billing identity → (activation notice) → QR → data confirmed. Not paid yet. */
async function chargedOrder(h: Harness, billing: Record<string, unknown> | null = NIT_BUYER) {
  const lead = await h.call('sales', 'upsert_lead', {
    channel: 'email',
    handle: `cliente+inv${++seq}@example.com`,
  });
  const q = await h.call('sales', 'create_quote', {
    lead_id: lead.data.lead_id,
    product_type: 'workspace',
    sku: 'ws-starter',
    quantity: 2,
    term_months: 12,
    facts: { domain: 'example-customer.test' },
  });
  if (!q.ok) throw new Error(JSON.stringify(q.error));
  const orderId = q.data.order_id as string;
  const quoteId = q.data.quote.quote_id as string;
  const acc = await h.call('sales', 'accept_quote_terms', {
    order_id: orderId,
    quote_id: quoteId,
    accepted_policies: q.data.quote.policies_to_disclose,
  });
  if (!acc.ok) throw new Error(JSON.stringify(acc.error));
  if (billing) {
    const b = await h.call('sales', 'set_billing_details', { order_id: orderId, ...billing });
    if (!b.ok) throw new Error(JSON.stringify(b.error));
  }
  if (q.data.fulfillment_mode === 'pending_balance') {
    const n = await h.call('sales', 'accept_activation_notice', {
      order_id: orderId,
      quote_id: quoteId,
      accepted: true,
    });
    if (!n.ok) throw new Error(JSON.stringify(n.error));
  }
  const c = await h.call('sales', 'issue_charge', { quote_id: quoteId });
  if (!c.ok) throw new Error(JSON.stringify(c.error));
  const values = { domain: 'example-customer.test', adminEmail: 'admin@example-customer.test' };
  await h.call('sales', 'confirm_provisioning_data', { order_id: orderId, values, read_back_values: values });
  return { orderId, quoteId, mode: q.data.fulfillment_mode as string };
}

async function pay(h: Harness, quoteId: string) {
  await payQuote(h, quoteId);
  await h.services.rc?.flush();
}

const state = async (h: Harness, orderId: string) => (await h.repos.orders.get(orderId))?.state;
const awaitingMails = (h: Harness) => h.email.sent.filter((m) => m.tag === 'rc_awaiting_balance');
const awaitingHooks = (h: Harness) =>
  (h.financeWebhook?.sent ?? []).filter((d) => d.event === 'rc.order.awaiting_balance');

describe('RC gate × SIAT invoicing: one invoice job at payment, both paths', () => {
  it('reserved (fits): one invoice job at payment, automatic activation, request sent by the worker', async () => {
    const h = await H(100_00);
    const o = await chargedOrder(h);
    expect(o.mode).toBe('reserved');
    await pay(h, o.quoteId);
    expect(await state(h, o.orderId)).toBe('active');
    expect(h.rcClient?.calls).toHaveLength(1);
    expect(await invoiceTrail(h, o.quoteId)).toEqual({ jobs: 1, tasks: 0 });
    await h.services.invoicing.runOnce();
    expect(h.invoicer.submissions).toHaveLength(1);
    // A later advance (activation path) never enqueues a second one.
    await h.services.fulfillment.advance(o.orderId);
    expect(await invoiceTrail(h, o.quoteId)).toEqual({ jobs: 1, tasks: 0 });
  });

  it('pending_balance: one invoice job at payment (before activation) + awaiting_balance alerts', async () => {
    const h = await H(50);
    const o = await chargedOrder(h);
    expect(o.mode).toBe('pending_balance');
    await pay(h, o.quoteId);
    expect(await state(h, o.orderId)).toBe('awaiting_balance');
    expect(h.rcClient?.calls).toHaveLength(0);
    expect(await invoiceTrail(h, o.quoteId)).toEqual({ jobs: 1, tasks: 0 });
    expect(awaitingMails(h)).toHaveLength(1);
    expect(awaitingMails(h)[0]?.text).toContain('Razón social: Empresa Cliente Ficticia S.R.L.');
    expect(awaitingHooks(h)[0]?.payload.billing_name).toBe('Empresa Cliente Ficticia S.R.L.');

    // Finance tops up and releases: activation, still exactly one invoice job.
    h.rcClient?.setBalance(100_00);
    await h.services.rcRelease?.releasePending();
    expect(await state(h, o.orderId)).toBe('active');
    expect(await invoiceTrail(h, o.quoteId)).toEqual({ jobs: 1, tasks: 0 });
  });

  it('a replayed webhook (same event, and a redelivery with a new id) never creates a second job', async () => {
    for (const balance of [100_00, 50]) {
      const h = await H(balance);
      const o = await chargedOrder(h);
      const webhook = kaiaWebhook({
        eventId: `evt_replay_${balance}`,
        type: 'charge.paid',
        data: await paidData(h, o.quoteId),
        at: h.clock.now(),
      });
      await h.services.paymentEvents.ingest(webhook);
      await h.services.paymentEvents.processPending();
      await h.services.rc?.flush();
      expect(await h.services.paymentEvents.ingest(webhook)).toMatchObject({
        accepted: true,
        duplicate: true,
      });
      await h.services.paymentEvents.processPending();
      await pay(h, o.quoteId); // same charge, new provider event id
      expect(await invoiceTrail(h, o.quoteId)).toEqual({ jobs: 1, tasks: 0 });
      expect(await state(h, o.orderId)).toBe(balance === 50 ? 'awaiting_balance' : 'active');
      expect(awaitingMails(h)).toHaveLength(balance === 50 ? 1 : 0);
    }
  });

  it('"sin factura": no job, no task, nothing to the provider; activation and awaiting_balance continue', async () => {
    // Fits → activation.
    const h = await H(100_00);
    const o = await chargedOrder(h, SIN_FACTURA);
    await pay(h, o.quoteId);
    expect(await state(h, o.orderId)).toBe('active');
    expect(await invoiceTrail(h, o.quoteId)).toEqual({ jobs: 0, tasks: 0 });
    await h.services.invoicing.runOnce();
    expect(h.invoicer.submissions).toHaveLength(0);

    // Pending balance → awaiting_balance with alerts (razón social null), then release → activation.
    const h2 = await H(50);
    const p = await chargedOrder(h2, SIN_FACTURA);
    expect(p.mode).toBe('pending_balance');
    await pay(h2, p.quoteId);
    expect(await state(h2, p.orderId)).toBe('awaiting_balance');
    expect(await invoiceTrail(h2, p.quoteId)).toEqual({ jobs: 0, tasks: 0 });
    expect(awaitingMails(h2)[0]?.text).toContain('Razón social: (pendiente)');
    expect(awaitingHooks(h2)[0]?.payload.billing_name).toBeNull();
    h2.rcClient?.setBalance(100_00);
    await h2.services.rcRelease?.releasePending();
    expect(await state(h2, p.orderId)).toBe('active');
    await h2.services.invoicing.runOnce();
    expect(h2.invoicer.submissions).toHaveLength(0);
    expect(await invoiceTrail(h2, p.quoteId)).toEqual({ jobs: 0, tasks: 0 });
  });

  it('invoicing disabled: one human invoice_due task per paid order in both paths, no job (unchanged)', async () => {
    for (const balance of [100_00, 50]) {
      const h = await H(balance, null);
      const o = await chargedOrder(h, null);
      await pay(h, o.quoteId);
      await pay(h, o.quoteId); // redelivery
      expect(await state(h, o.orderId)).toBe(balance === 50 ? 'awaiting_balance' : 'active');
      expect(await invoiceTrail(h, o.quoteId)).toEqual({ jobs: 0, tasks: 1 });
      expect(h.invoicer.submissions).toHaveLength(0);
    }
  });
});
