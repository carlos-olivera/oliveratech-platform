import { describe, expect, it } from 'vitest';
import { customerOrderRef } from '../../src/domain/customer-copy.js';
import type { SupportCase } from '../../src/domain/model.js';
import {
  createHarness,
  type Harness,
  kaiaWebhook,
  paidData,
  quoteAndCharge,
  TEST_CONTACT_EMAIL,
} from '../helpers/harness.js';

/**
 * Owner decision (11 Dec 2026): an extra payment is refunded within 48 hours. Through the signed webhook path:
 *  (i) the SAME payment delivered again (same event id, or the same charge without a different provider payment
 *      reference) is idempotent — not money;
 * (ii) a REAL extra payment (another provider payment of an already-paid charge, a payment of a charge whose order
 *      is already paid by another charge, a payment for a cancelled order) is recorded (refund due), opens one
 *      refund case escalated to the board and e-mails the customer once — never ignored, never refunded by code.
 */

const EXTRA_TEXT = (orderId: string) =>
  `Hola: recibimos un pago adicional para tu pedido ${customerOrderRef(orderId)}. No tienes que hacer nada: ` +
  'te lo devolvemos dentro de 48 horas. Si tienes dudas, responde a este correo.';

async function deliver(
  h: Harness,
  quoteId: string,
  eventId: string,
  overrides: Record<string, unknown> = {},
) {
  const r = await h.services.paymentEvents.ingest(
    kaiaWebhook({
      eventId,
      type: 'charge.paid',
      data: await paidData(h, quoteId, overrides),
      at: h.clock.now(),
    }),
  );
  expect(r.httpStatus).toBe(200);
  await h.services.paymentEvents.processPending();
  return r;
}

const extraMails = (h: Harness) => h.email.sent.filter((m) => m.tag === 'extra_payment_refund');
const ledgerKinds = async (h: Harness) => (await h.repos.ledgerReader.list({})).map((e) => e.kind);
const snapshot = (h: Harness) =>
  h.memory!.snapshot() as {
    cases: SupportCase[];
    paymentEvents: Array<{ eventId: string; outcome: string | null }>;
  };
const refundCases = (h: Harness) => snapshot(h).cases.filter((c) => c.category === 'refund_request');
const refundTasks = async (h: Harness) =>
  (await h.repos.boardTasks.listOpen()).filter((t) => t.reason === 'case_refund_request');

describe('duplicate deliveries are idempotent (not money)', () => {
  it('the same event id redelivered, and the same payment under a new event id, record nothing more', async () => {
    const h = await createHarness();
    const { orderId, quoteId } = await quoteAndCharge(h);
    await deliver(h, quoteId, 'evt_dup_1');
    expect((await h.repos.orders.get(orderId))?.state).toBe('paid');
    expect(await deliver(h, quoteId, 'evt_dup_1')).toMatchObject({ duplicate: true });
    // Same charge, same provider payment reference (payer.providerTxId), another event id: a redelivery.
    await deliver(h, quoteId, 'evt_dup_2');
    expect(await ledgerKinds(h)).toEqual(['payment_received']);
    expect(refundCases(h)).toEqual([]);
    expect(await refundTasks(h)).toEqual([]);
    expect(extraMails(h)).toEqual([]);
    const events = snapshot(h).paymentEvents.map((e) => [e.eventId, e.outcome]);
    expect(events).toEqual([
      ['evt_dup_1', 'paid'],
      ['evt_dup_2', 'already_recorded'],
    ]);
  });
});

describe('a REAL extra payment is recorded, escalated and told to the customer — once', () => {
  it('a second provider payment of the same, already-paid charge', async () => {
    const h = await createHarness();
    const { orderId, quoteId } = await quoteAndCharge(h);
    await deliver(h, quoteId, 'evt_x_1');
    const invoiceTasksBefore = (await h.repos.boardTasks.listOpen()).filter((t) => t.kind === 'invoice_due');
    await deliver(h, quoteId, 'evt_x_2', {
      payer: { providerTxId: 'ptx_fixture_2', maskedName: 'J*** P***' },
    });

    // Money recorded as an extra payment (refund due), never as order revenue.
    const ledger = await h.repos.ledgerReader.list({});
    expect(ledger.map((e) => e.kind)).toEqual(['payment_received', 'extra_payment_received']);
    expect(ledger[1]).toMatchObject({
      orderId,
      amountMinor: ledger[0]!.amountMinor,
      refs: { refundDue: true, extraReason: 'second_payment_same_charge', paymentRef: 'ptx_fixture_2' },
    });
    // No second invoice and no order change.
    expect((await h.repos.boardTasks.listOpen()).filter((t) => t.kind === 'invoice_due')).toEqual(
      invoiceTasksBefore,
    );
    expect((await h.repos.orders.get(orderId))?.state).toBe('paid');
    // One refund case, escalated to the board like every money case.
    expect(refundCases(h)).toEqual([
      expect.objectContaining({ orderId, involvesMoneyOrLegal: true, status: 'open' }),
    ]);
    expect(refundCases(h)[0]!.summary).toContain(customerOrderRef(orderId));
    expect(await refundTasks(h)).toEqual([
      expect.objectContaining({
        kind: 'escalation',
        orderId,
        refs: expect.objectContaining({
          caseId: refundCases(h)[0]!.id,
          extraReason: 'second_payment_same_charge',
        }),
      }),
    ]);
    // The customer is told at the contact e-mail, with the approved text.
    expect(extraMails(h)).toEqual([
      expect.objectContaining({
        to: TEST_CONTACT_EMAIL,
        subject: 'Recibimos un pago adicional',
        text: EXTRA_TEXT(orderId),
        from: 'notices',
      }),
    ]);

    // Redeliveries of the extra payment (same event id; another event id, same payment reference): nothing more.
    expect(
      await deliver(h, quoteId, 'evt_x_2', {
        payer: { providerTxId: 'ptx_fixture_2', maskedName: 'J*** P***' },
      }),
    ).toMatchObject({ duplicate: true });
    await deliver(h, quoteId, 'evt_x_3', {
      payer: { providerTxId: 'ptx_fixture_2', maskedName: 'J*** P***' },
    });
    expect(await ledgerKinds(h)).toEqual(['payment_received', 'extra_payment_received']);
    expect(refundCases(h)).toHaveLength(1);
    expect(await refundTasks(h)).toHaveLength(1);
    expect(extraMails(h)).toHaveLength(1);
    expect(snapshot(h).paymentEvents.find((e) => e.eventId === 'evt_x_3')?.outcome).toBe(
      'extra_payment_already_recorded',
    );
    // No PII in logs: the contact e-mail never appears.
    expect(h.logLines.join('\n')).not.toContain(TEST_CONTACT_EMAIL);
  });

  it('a payment of another charge of an order that is already paid', async () => {
    const h = await createHarness();
    const { orderId, quoteId } = await quoteAndCharge(h);
    await deliver(h, quoteId, 'evt_o_1');
    // A second (older/other) QR of the same order, e.g. issued before a re-quote: written directly.
    const quote = (await h.repos.quotes.get(quoteId))!;
    const charge = (await h.repos.charges.getByQuote(quoteId))!;
    await h.repos.quotes.insert({ ...quote, id: 'quo_second_fixture' });
    await h.repos.charges.insert({
      ...charge,
      id: 'chg_second_fixture',
      quoteId: 'quo_second_fixture',
      idempotencyKey: 'idem-second-fixture',
      status: 'expired',
      providerChargeId: 'pch_second_fixture',
      providerReference: 'REF-SECOND-FIXTURE',
    });
    await deliver(h, 'quo_second_fixture', 'evt_o_2');
    expect(await ledgerKinds(h)).toEqual(['payment_received', 'extra_payment_received']);
    expect((await h.repos.ledgerReader.list({}))[1]!.refs).toMatchObject({
      extraReason: 'order_already_paid',
      chargeId: 'pch_second_fixture',
    });
    expect((await h.repos.charges.get('chg_second_fixture'))?.status).toBe('paid');
    expect((await h.repos.orders.get(orderId))?.state).toBe('paid');
    expect(refundCases(h)).toHaveLength(1);
    expect(extraMails(h)).toHaveLength(1);
    await deliver(h, 'quo_second_fixture', 'evt_o_3');
    expect(refundCases(h)).toHaveLength(1);
    expect(extraMails(h)).toHaveLength(1);
  });

  it('a payment for a cancelled order is a refund, not an order payment', async () => {
    const h = await createHarness();
    const { orderId, quoteId } = await quoteAndCharge(h);
    await h.services.paymentEvents.ingest(
      kaiaWebhook({
        eventId: 'evt_c_0',
        type: 'charge.cancelled',
        data: { ...(await paidData(h, quoteId)), status: 'cancelled' },
        at: h.clock.now(),
      }),
    );
    await h.services.paymentEvents.processPending();
    expect((await h.repos.orders.get(orderId))?.state).toBe('cancelled');
    await deliver(h, quoteId, 'evt_c_1');
    expect(await ledgerKinds(h)).toEqual(['extra_payment_received']);
    expect((await h.repos.ledgerReader.list({}))[0]!.refs.extraReason).toBe('order_cancelled');
    expect((await h.repos.orders.get(orderId))?.state).toBe('cancelled');
    expect((await h.repos.boardTasks.listOpen()).some((t) => t.kind === 'invoice_due')).toBe(false);
    expect(refundCases(h)).toHaveLength(1);
    expect(extraMails(h).map((m) => m.to)).toEqual([TEST_CONTACT_EMAIL]);
  });

  it('never e-mails the admin mailbox of a domain that is not active yet', async () => {
    const h = await createHarness();
    const { orderId, quoteId } = await quoteAndCharge(h);
    await deliver(h, quoteId, 'evt_n_1');
    // Only the (not yet existing) admin mailbox is left: the contacts are gone.
    await h.repos.orderContacts.deleteForOrders([orderId]);
    const customer = (await h.repos.customers.getByLead((await h.repos.orders.get(orderId))!.leadId))!;
    for (const c of await h.repos.contacts.listForCustomer(customer.id))
      if (c.kind === 'email') await h.repos.contacts.markRemoved(c.id, h.clock.now());
    await deliver(h, quoteId, 'evt_n_2', {
      payer: { providerTxId: 'ptx_fixture_9', maskedName: 'J*** P***' },
    });
    expect(refundCases(h)).toHaveLength(1);
    expect(extraMails(h)).toEqual([]);
    expect(h.logLines.some((l) => l.includes('extra payment e-mail not sent'))).toBe(true);
  });

  it('reconciliation counts the extra payment as received money', async () => {
    const h = await createHarness();
    const { quoteId } = await quoteAndCharge(h);
    await deliver(h, quoteId, 'evt_r_1');
    await deliver(h, quoteId, 'evt_r_2', {
      payer: { providerTxId: 'ptx_fixture_3', maskedName: 'J*** P***' },
    });
    const charge = (await h.repos.charges.getByQuote(quoteId))!;
    const t = await h.repos.ledgerReader.reconciliationTotals(charge.provider, charge.currency);
    expect(t).toMatchObject({ paymentsCount: 2, paymentsGrossMinor: 2 * charge.amountMinor });
  });
});
