import { describe, expect, it } from 'vitest';
import {
  KaiaPayWebhookVerifier,
  parseSignatureHeader,
  signKaiaPayPayload,
} from '../../src/adapters/payments/kaia-pay/webhook-verifier.js';
import {
  createHarness,
  kaiaWebhook,
  paidData,
  quoteAndCharge,
  TEST_WEBHOOK_SECRET,
} from '../helpers/harness.js';

const AT = new Date('2026-03-10T12:00:00.000Z');
const charge = {
  chargeId: 'ch_x',
  reference: 'KPY-0123456789ABCDEF',
  amount: 10.5,
  amountCents: 1050,
  currency: 'BOB',
  status: 'paid',
};

describe('KaiaPayWebhookVerifier', () => {
  const v = new KaiaPayWebhookVerifier({ secret: TEST_WEBHOOK_SECRET });

  it('accepts a valid signature over the raw body', () => {
    const r = v.verify(kaiaWebhook({ eventId: 'evt_1', type: 'charge.paid', data: charge, at: AT }));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.event.eventId).toBe('evt_1');
      expect(r.event.data.charge?.amountCents).toBe(1050);
      expect(r.event.data.charge?.amount).toBe('10.5');
    }
  });

  it('rejects a wrong signature', () => {
    const r = v.verify(
      kaiaWebhook({
        eventId: 'evt_1',
        type: 'charge.paid',
        data: charge,
        at: AT,
        secret: 'whsec_some_other_fixture_secret',
      }),
    );
    expect(r).toEqual({ ok: false, reason: 'signature_mismatch' });
  });

  it('rejects a body modified after signing (signature is over the raw bytes)', () => {
    const req = kaiaWebhook({ eventId: 'evt_1', type: 'charge.paid', data: charge, at: AT });
    req.rawBody = Buffer.from(req.rawBody.toString('utf8').replace('1050', '1'));
    expect(v.verify(req)).toEqual({ ok: false, reason: 'signature_mismatch' });
  });

  it('rejects stale and future timestamps beyond 5 minutes', () => {
    const t = Math.floor(AT.getTime() / 1000);
    expect(
      v.verify(kaiaWebhook({ eventId: 'evt_1', type: 'charge.paid', data: charge, at: AT, t: t - 301 })),
    ).toEqual({
      ok: false,
      reason: 'timestamp_outside_tolerance',
    });
    expect(
      v.verify(kaiaWebhook({ eventId: 'evt_1', type: 'charge.paid', data: charge, at: AT, t: t + 301 })).ok,
    ).toBe(false);
    expect(
      v.verify(kaiaWebhook({ eventId: 'evt_1', type: 'charge.paid', data: charge, at: AT, t: t - 299 })).ok,
    ).toBe(true);
  });

  it('accepts when any of two v1 values matches (provider rotation grace)', () => {
    const body = JSON.stringify({ id: 'evt_2', type: 'charge.paid', data: charge });
    const t = Math.floor(AT.getTime() / 1000);
    const good = signKaiaPayPayload(TEST_WEBHOOK_SECRET, t, body);
    const r = v.verify(
      kaiaWebhook({
        eventId: 'evt_2',
        type: 'charge.paid',
        data: charge,
        at: AT,
        rawBody: body,
        signatures: ['0'.repeat(64), good],
      }),
    );
    expect(r.ok).toBe(true);
  });

  it('accepts our previous secret during our own rotation', () => {
    const rotated = new KaiaPayWebhookVerifier({
      secret: 'whsec_new_fixture_secret_value',
      previousSecret: TEST_WEBHOOK_SECRET,
    });
    expect(
      rotated.verify(kaiaWebhook({ eventId: 'evt_3', type: 'charge.paid', data: charge, at: AT })).ok,
    ).toBe(true);
  });

  it('fails closed (rejects everything) when no secret is configured', () => {
    const unconfigured = new KaiaPayWebhookVerifier({ secret: null });
    expect(
      unconfigured.verify(kaiaWebhook({ eventId: 'evt_1', type: 'charge.paid', data: charge, at: AT })),
    ).toEqual({
      ok: false,
      reason: 'webhook_secret_not_configured',
    });
  });

  it('rejects unsigned / malformed requests', () => {
    const req = kaiaWebhook({ eventId: 'evt_1', type: 'charge.paid', data: charge, at: AT });
    expect(v.verify({ ...req, headers: { ...req.headers, 'x-paybo-signature': undefined } }).ok).toBe(false);
    expect(v.verify({ ...req, headers: { ...req.headers, 'x-paybo-signature': 'v1=abc' } })).toEqual({
      ok: false,
      reason: 'malformed_signature',
    });
    expect(v.verify({ ...req, headers: { ...req.headers, 'x-paybo-event-id': 'not-an-evt' } })).toEqual({
      ok: false,
      reason: 'invalid_event_id',
    });
  });

  it('rejects when the body id/type disagree with the signed headers', () => {
    const body = JSON.stringify({ id: 'evt_other', type: 'charge.paid', data: charge });
    expect(
      v.verify(kaiaWebhook({ eventId: 'evt_1', type: 'charge.paid', data: charge, at: AT, rawBody: body })),
    ).toEqual({
      ok: false,
      reason: 'event_id_mismatch',
    });
  });

  it('parses signature headers strictly', () => {
    expect(parseSignatureHeader(`t=1,v1=${'a'.repeat(64)},v1=${'b'.repeat(64)}`)?.v1).toHaveLength(2);
    expect(parseSignatureHeader('t=1')).toBeNull();
    expect(parseSignatureHeader(`t=x,v1=${'a'.repeat(64)}`)).toBeNull();
  });

  it('drops payer data except the provider transaction id (minimization)', () => {
    const r = v.verify(
      kaiaWebhook({
        eventId: 'evt_4',
        type: 'charge.paid',
        data: {
          ...charge,
          payer: { providerTxId: 'ptx_1', maskedName: 'J*** P***', maskedAccount: '****1234' },
        },
        at: AT,
      }),
    );
    expect(r.ok && JSON.stringify(r.event.data)).not.toContain('J***');
    expect(r.ok && r.event.data.charge?.payerProviderTxId).toBe('ptx_1');
  });
});

describe('payment event processing', () => {
  it('replays/redeliveries are deduplicated by event id (idempotent, single ledger entry)', async () => {
    const h = await createHarness();
    const { quoteId } = await quoteAndCharge(h);
    const data = await paidData(h, quoteId);
    const first = await h.services.paymentEvents.ingest(
      kaiaWebhook({ eventId: 'evt_dup', type: 'charge.paid', data, at: h.clock.now() }),
    );
    const second = await h.services.paymentEvents.ingest(
      kaiaWebhook({ eventId: 'evt_dup', type: 'charge.paid', data, at: h.clock.now() }),
    );
    expect(first).toMatchObject({ accepted: true, duplicate: false });
    expect(second).toMatchObject({ accepted: true, duplicate: true });
    await h.services.paymentEvents.processPending();
    // A different event id for the same paid charge does not double-record either.
    await h.services.paymentEvents.ingest(
      kaiaWebhook({ eventId: 'evt_dup_2', type: 'charge.paid', data, at: h.clock.now() }),
    );
    await h.services.paymentEvents.processPending();
    expect(await h.repos.ledgerReader.list({})).toHaveLength(1);
  });

  it('invalid signature is rejected and nothing is persisted', async () => {
    const h = await createHarness();
    const { quoteId, orderId } = await quoteAndCharge(h);
    const r = await h.services.paymentEvents.ingest(
      kaiaWebhook({
        eventId: 'evt_bad',
        type: 'charge.paid',
        data: await paidData(h, quoteId),
        at: h.clock.now(),
        secret: 'whsec_attacker_fixture_secret',
      }),
    );
    expect(r).toMatchObject({ httpStatus: 401, accepted: false });
    expect(await h.services.paymentEvents.processPending()).toBe(0);
    expect((await h.repos.orders.get(orderId))?.state).toBe('charge_issued');
  });

  it.each([
    ['amountCents', { amountCents: 1 }],
    ['decimal amount', { amount: 0.01 }],
    ['amountMismatch flag', { amountMismatch: true }],
    ['currency', { currency: 'USD' }],
  ])('%s mismatch → not paid, not ledgered, alert', async (_label, override) => {
    const h = await createHarness();
    const { quoteId, orderId } = await quoteAndCharge(h);
    await h.services.paymentEvents.ingest(
      kaiaWebhook({
        eventId: 'evt_mm',
        type: 'charge.paid',
        data: await paidData(h, quoteId, override),
        at: h.clock.now(),
      }),
    );
    await h.services.paymentEvents.processPending();
    expect((await h.repos.orders.get(orderId))?.state).toBe('charge_issued');
    expect(await h.repos.ledgerReader.list({})).toHaveLength(0);
    expect(
      (await h.repos.boardTasks.listOpen()).some(
        (t) => t.reason === 'paid_event_amount_or_currency_mismatch',
      ),
    ).toBe(true);
  });

  it('unknown charge → rejected + alert, nothing paid', async () => {
    const h = await createHarness();
    await quoteAndCharge(h);
    await h.services.paymentEvents.ingest(
      kaiaWebhook({
        eventId: 'evt_unknown',
        type: 'charge.paid',
        data: { ...charge, chargeId: 'ch_never_issued', reference: 'KPY-FFFFFFFFFFFFFFFF' },
        at: h.clock.now(),
      }),
    );
    await h.services.paymentEvents.processPending();
    expect(await h.repos.ledgerReader.list({})).toHaveLength(0);
    expect(
      (await h.repos.boardTasks.listOpen()).some((t) => t.reason === 'paid_event_for_unknown_charge'),
    ).toBe(true);
  });

  it('chargeId and reference pointing to different charges → treated as unknown', async () => {
    const h = await createHarness();
    const { quoteId } = await quoteAndCharge(h);
    await h.services.paymentEvents.ingest(
      kaiaWebhook({
        eventId: 'evt_mixed',
        type: 'charge.paid',
        data: await paidData(h, quoteId, { reference: 'KPY-AAAAAAAAAAAAAAAA' }),
        at: h.clock.now(),
      }),
    );
    await h.services.paymentEvents.processPending();
    expect(await h.repos.ledgerReader.list({})).toHaveLength(0);
  });

  it('paid_late on an expired quote → recorded (paid) but held for human review, never auto-provisioned', async () => {
    const h = await createHarness();
    const { quoteId, orderId } = await quoteAndCharge(h);
    await h.call('sales', 'confirm_provisioning_data', {
      order_id: orderId,
      values: { domain: 'example-customer.test', adminEmail: 'admin@example-customer.test' },
      read_back_values: { domain: 'example-customer.test', adminEmail: 'admin@example-customer.test' },
    });
    // QR expired → order expired.
    await h.services.paymentEvents.ingest(
      kaiaWebhook({
        eventId: 'evt_exp',
        type: 'charge.expired',
        data: await paidData(h, quoteId, { status: 'expired' }),
        at: h.clock.now(),
      }),
    );
    await h.services.paymentEvents.processPending();
    expect((await h.repos.orders.get(orderId))?.state).toBe('expired');

    h.clock.advanceHours(30);
    await h.services.paymentEvents.ingest(
      kaiaWebhook({
        eventId: 'evt_late',
        type: 'charge.paid',
        data: await paidData(h, quoteId, { status: 'paid_late', late: true }),
        at: h.clock.now(),
      }),
    );
    await h.services.paymentEvents.processPending();
    const order = await h.repos.orders.get(orderId);
    expect(order?.state).toBe('awaiting_human');
    expect(order?.holdReason).toBe('late_payment_on_expired_quote');
    const ledger = await h.repos.ledgerReader.list({});
    expect(ledger).toHaveLength(1);
    expect(ledger[0]?.refs.status).toBe('paid_late');
    expect(ledger[0]?.refs.late).toBe(true);
    expect(h.wholesaler.calls).toHaveLength(0);
  });

  it('ledger entry on paid is GROSS only, with the documented reconciliation fields and no commission/net', async () => {
    const h = await createHarness();
    const { quoteId, orderId } = await quoteAndCharge(h);
    const data = await paidData(h, quoteId, { provider: 'rail-fixture', providerPaymentId: 'pp_1' });
    await h.services.paymentEvents.ingest(
      kaiaWebhook({ eventId: 'evt_gross', type: 'charge.paid', data, at: h.clock.now() }),
    );
    await h.services.paymentEvents.processPending();
    const [entry] = await h.repos.ledgerReader.list({});
    expect(entry?.kind).toBe('payment_received');
    expect(entry?.orderId).toBe(orderId);
    expect(entry?.amountMinor).toBe(19115);
    expect(entry?.refs).toMatchObject({
      paymentProvider: 'kaia-pay',
      chargeId: data.chargeId,
      reference: data.reference,
      externalReference: quoteId,
      amount: '191.15',
      amountCents: 19115,
      currency: 'BOB',
      status: 'paid',
      paidAt: data.paidAt,
      eventId: 'evt_gross',
      late: false,
      rail: 'rail-fixture',
      providerPaymentId: 'pp_1',
      payerProviderTxId: 'ptx_fixture_1',
    });
    const keys = Object.keys(entry?.refs ?? {})
      .join(',')
      .toLowerCase();
    expect(keys).not.toMatch(/commission|net|fee/);
    expect(JSON.stringify(entry)).not.toContain('J***');
  });

  it('charge.expired / charge.cancelled / charge.failed update the order by code', async () => {
    const h = await createHarness();
    const a = await quoteAndCharge(h);
    await h.services.paymentEvents.ingest(
      kaiaWebhook({
        eventId: 'evt_c1',
        type: 'charge.cancelled',
        data: await paidData(h, a.quoteId, { status: 'cancelled' }),
        at: h.clock.now(),
      }),
    );
    await h.services.paymentEvents.processPending();
    expect((await h.repos.orders.get(a.orderId))?.state).toBe('cancelled');

    const b = await quoteAndCharge(h);
    await h.services.paymentEvents.ingest(
      kaiaWebhook({
        eventId: 'evt_f1',
        type: 'charge.failed',
        data: await paidData(h, b.quoteId, { status: 'failed' }),
        at: h.clock.now(),
      }),
    );
    await h.services.paymentEvents.processPending();
    expect((await h.repos.orders.get(b.orderId))?.state).toBe('awaiting_human');
  });

  it('an event already claimed by another worker is skipped (no double processing, no busy loop)', async () => {
    const h = await createHarness();
    const { quoteId } = await quoteAndCharge(h);
    await h.services.paymentEvents.ingest(
      kaiaWebhook({
        eventId: 'evt_claimed',
        type: 'charge.paid',
        data: await paidData(h, quoteId),
        at: h.clock.now(),
      }),
    );
    const original = h.repos.paymentEvents.claim;
    h.repos.paymentEvents.claim = async () => false; // simulate a lock held by another replica
    expect(await h.services.paymentEvents.processPending()).toBe(0);
    expect(await h.repos.ledgerReader.list({})).toHaveLength(0);
    h.repos.paymentEvents.claim = original;
    expect(await h.services.paymentEvents.processPending()).toBe(1);
  });

  it('unknown event types and webhook.test are accepted and ignored safely', async () => {
    const h = await createHarness();
    await h.services.paymentEvents.ingest(
      kaiaWebhook({ eventId: 'evt_t', type: 'webhook.test', data: {}, at: h.clock.now() }),
    );
    await h.services.paymentEvents.ingest(
      kaiaWebhook({ eventId: 'evt_u', type: 'future.thing', data: { x: 1 }, at: h.clock.now() }),
    );
    expect(await h.services.paymentEvents.processPending()).toBe(2);
    expect(await h.repos.ledgerReader.list({})).toHaveLength(0);
  });
});

describe('settlements', () => {
  async function paidOrder(h: Awaited<ReturnType<typeof createHarness>>, n: number) {
    const { quoteId } = await quoteAndCharge(h);
    await h.services.paymentEvents.ingest(
      kaiaWebhook({
        eventId: `evt_pay_${n}`,
        type: 'charge.paid',
        data: await paidData(h, quoteId),
        at: h.clock.now(),
      }),
    );
    await h.services.paymentEvents.processPending();
  }
  const settlementData = (o: Record<string, unknown> = {}) => ({
    dispersionId: 'disp_fixture_1',
    grossCents: 38230,
    commissionCents: 40,
    netCents: 38190,
    count: 2,
    status: 'confirmed',
    lastSyncedAt: '2026-03-11T12:00:00.000Z',
    ...o,
  });

  it('settlement.confirmed writes one settlement entry by dispersionId with provider-reported figures (reconciled)', async () => {
    const h = await createHarness();
    await paidOrder(h, 1);
    await paidOrder(h, 2);
    await h.services.paymentEvents.ingest(
      kaiaWebhook({
        eventId: 'evt_s1',
        type: 'settlement.confirmed',
        data: settlementData(),
        at: h.clock.now(),
      }),
    );
    await h.services.paymentEvents.processPending();
    const s = (await h.repos.ledgerReader.list({})).filter((e) => e.kind === 'settlement_reported');
    expect(s).toHaveLength(1);
    expect(s[0]?.amountMinor).toBe(38190);
    expect(s[0]?.refs).toMatchObject({
      dispersionId: 'disp_fixture_1',
      grossMinor: 38230,
      commissionMinor: 40,
      netMinor: 38190,
      count: 2,
    });
    expect((await h.repos.boardTasks.listOpen()).some((t) => t.kind === 'settlement_alert')).toBe(false);
  });

  it('duplicate settlement (same event or same dispersionId) is deduped', async () => {
    const h = await createHarness();
    await paidOrder(h, 1);
    await paidOrder(h, 2);
    const ev = () =>
      kaiaWebhook({
        eventId: 'evt_s1',
        type: 'settlement.confirmed',
        data: settlementData(),
        at: h.clock.now(),
      });
    await h.services.paymentEvents.ingest(ev());
    expect((await h.services.paymentEvents.ingest(ev())).accepted && true).toBe(true);
    await h.services.paymentEvents.ingest(
      kaiaWebhook({
        eventId: 'evt_s1_again',
        type: 'settlement.confirmed',
        data: settlementData(),
        at: h.clock.now(),
      }),
    );
    await h.services.paymentEvents.processPending();
    expect(
      (await h.repos.ledgerReader.list({})).filter((e) => e.kind === 'settlement_reported'),
    ).toHaveLength(1);
  });

  it('batch discrepancy (gross/count vs our verified payments) → alert, figures recorded as reported, no correction', async () => {
    const h = await createHarness();
    await paidOrder(h, 1);
    await h.services.paymentEvents.ingest(
      kaiaWebhook({
        eventId: 'evt_s2',
        type: 'settlement.confirmed',
        data: settlementData(),
        at: h.clock.now(),
      }),
    );
    await h.services.paymentEvents.processPending();
    const alerts = (await h.repos.boardTasks.listOpen()).filter((t) => t.kind === 'settlement_alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.reason).toContain('gross_ne_unsettled_payments');
    expect(alerts[0]?.refs).toMatchObject({ reportedGrossMinor: '38230', expectedGrossMinor: '19115' });
    // Payment entry untouched; settlement entry holds provider figures as reported.
    const entries = await h.repos.ledgerReader.list({});
    expect(entries.find((e) => e.kind === 'payment_received')?.amountMinor).toBe(19115);
    expect(entries.find((e) => e.kind === 'settlement_reported')?.refs.grossMinor).toBe(38230);
  });

  it('inconsistent provider figures (gross − commission ≠ net) → alert', async () => {
    const h = await createHarness();
    await paidOrder(h, 1);
    await paidOrder(h, 2);
    await h.services.paymentEvents.ingest(
      kaiaWebhook({
        eventId: 'evt_s3',
        type: 'settlement.confirmed',
        data: settlementData({ netCents: 3000 }),
        at: h.clock.now(),
      }),
    );
    await h.services.paymentEvents.processPending();
    expect(
      (await h.repos.boardTasks.listOpen()).some((t) => t.reason.includes('gross_minus_commission_ne_net')),
    ).toBe(true);
  });

  it('unparseable settlement → no ledger entry, alert', async () => {
    const h = await createHarness();
    await h.services.paymentEvents.ingest(
      kaiaWebhook({
        eventId: 'evt_s4',
        type: 'settlement.confirmed',
        data: { dispersionId: 'disp_x' },
        at: h.clock.now(),
      }),
    );
    await h.services.paymentEvents.processPending();
    expect(await h.repos.ledgerReader.list({})).toHaveLength(0);
    expect(
      (await h.repos.boardTasks.listOpen()).some((t) => t.reason === 'settlement_event_unparseable'),
    ).toBe(true);
  });

  it('settlement.rejected → alert only', async () => {
    const h = await createHarness();
    await h.services.paymentEvents.ingest(
      kaiaWebhook({
        eventId: 'evt_s5',
        type: 'settlement.rejected',
        data: { dispersionId: 'disp_r' },
        at: h.clock.now(),
      }),
    );
    await h.services.paymentEvents.processPending();
    expect(await h.repos.ledgerReader.list({})).toHaveLength(0);
    expect((await h.repos.boardTasks.listOpen()).some((t) => t.reason === 'settlement_rejected')).toBe(true);
  });

  it('settlement info is readable only by finance_supervisor', async () => {
    const h = await createHarness();
    expect((await h.call('finance_supervisor', 'get_settlement_info', {})).ok).toBe(true);
    for (const role of ['attention', 'sales', 'support', 'marketing', 'ceo', 'qa'] as const) {
      expect((await h.call(role, 'get_settlement_info', {})).error.code).toBe('forbidden');
    }
  });
});
