import { describe, expect, it } from 'vitest';
import {
  chargeData,
  createChargeRequest,
  errorEnvelope,
  FIXTURE_CHARGE_CREATED,
  FIXTURE_ERROR_DEFINITIVE,
  FIXTURE_LIMITS,
  idempotencyKeyHeader,
  limitsData,
  okEnvelope,
  webhookEvent,
} from '../../e2e/lib/contracts/pay.js';
import { paySignatureHeader } from '../../e2e/lib/signing.js';
import { newCharge } from '../../e2e/sims/hosts/pay.js';
import {
  KaiaPayRestProvider,
  parseKaiaPayLimits,
} from '../../src/adapters/payments/kaia-pay/rest-provider.js';
import {
  KaiaPayWebhookVerifier,
  normalizeKaiaPayEvent,
  signKaiaPayPayload,
} from '../../src/adapters/payments/kaia-pay/webhook-verifier.js';
import { chargeIdempotencyKey } from '../../src/application/charge-service.js';
import { headerOf, recordingFetch } from './helpers.js';

const ORDER = 'ord_00000000-0000-4000-8000-0123456789ab';
const QUOTE = 'quo_00000000-0000-4000-8000-000000000001';
const provider = (f: typeof fetch) =>
  new KaiaPayRestProvider({
    baseUrl: 'https://pay.sandbox.test',
    apiKey: 'pbk_test_e2esandboxfixture',
    fetchImpl: f,
  });
const createReq = {
  quoteId: QUOTE,
  orderId: ORDER,
  amountMinor: 13900,
  currency: 'BOB',
  description: `Pedido ${ORDER.slice(-12)}`,
  idempotencyKey: chargeIdempotencyKey(QUOTE),
};

describe('payment gateway provider contract (simulator ↔ platform adapter)', () => {
  it('the production-observed 201 (qr.payload null, B1) matches the contract and the adapter accepts it', async () => {
    expect(okEnvelope(chargeData).safeParse(FIXTURE_CHARGE_CREATED).success).toBe(true);
    const { f } = recordingFetch(201, FIXTURE_CHARGE_CREATED);
    const c = await provider(f).createCharge(createReq);
    expect(c.qr.payload).toBeNull();
    expect(c.qr.imageUrl).toBe(FIXTURE_CHARGE_CREATED.data.qr_image_url);
    expect(c.qr.pageUrl).toBe(FIXTURE_CHARGE_CREATED.data.qr_page_url);
    expect(c.amountCents).toBe(13900);
  });

  it('what the simulator generates is valid for both the contract and the adapter', async () => {
    const body = createChargeRequest.parse({
      amount: 619.92,
      description: createReq.description,
      usoUnico: true,
      externalReference: QUOTE,
      metadata: { orderId: ORDER, quoteId: QUOTE },
    });
    const sim = newCharge(body, createReq.idempotencyKey, 'h', new Date(), 15 * 60_000);
    expect(chargeData.safeParse(sim.data).success).toBe(true);
    const { f } = recordingFetch(201, { ok: true, data: sim.data });
    const c = await provider(f).createCharge({ ...createReq, amountMinor: 61992 });
    expect(c.amountCents).toBe(61992);
    expect(c.status).toBe('qr_issued');
  });

  it('the request the adapter sends matches the simulator request contract (body + idempotency key)', async () => {
    const { f, calls } = recordingFetch(201, FIXTURE_CHARGE_CREATED);
    await provider(f).createCharge(createReq);
    const call = calls[0]!;
    expect(call.url).toBe('https://pay.sandbox.test/v1/charges');
    expect(createChargeRequest.safeParse(JSON.parse(String(call.init.body))).success).toBe(true);
    expect(idempotencyKeyHeader.safeParse(headerOf(call.init, 'idempotency-key')).success).toBe(true);
  });

  it('documented limits and error envelopes parse', () => {
    expect(okEnvelope(limitsData).safeParse(FIXTURE_LIMITS).success).toBe(true);
    const l = parseKaiaPayLimits(FIXTURE_LIMITS.data);
    expect(l.perChargeMaxMinor).toBe(500000);
    expect(errorEnvelope.safeParse(FIXTURE_ERROR_DEFINITIVE).success).toBe(true);
  });

  it('webhook: the simulator signature verifies with the platform verifier, and both signers agree', () => {
    const secret = 'whsec_e2esandboxfixture0001';
    const raw = JSON.stringify(
      webhookEvent.parse({
        id: 'evt_fixture0001',
        type: 'charge.paid',
        apiVersion: '2026-11-10',
        createdAt: '2026-12-01T12:05:00.000Z',
        data: {
          chargeId: FIXTURE_CHARGE_CREATED.data.chargeId,
          reference: FIXTURE_CHARGE_CREATED.data.reference,
          externalReference: QUOTE,
          status: 'paid',
          amount: '139.00',
          amountCents: 13900,
          currency: 'BOB',
          late: false,
          amountMismatch: false,
          paidAt: '2026-12-01T12:05:00.000Z',
          provider: 'gateway',
          providerPaymentId: '00000000000000000001',
          payer: { providerTxId: 'TX000000000001' },
        },
      }),
    );
    const t = Math.floor(Date.now() / 1000);
    const header = paySignatureHeader(secret, t, raw);
    expect(header).toBe(`t=${t},v1=${signKaiaPayPayload(secret, t, raw)}`);
    const v = new KaiaPayWebhookVerifier({ secret }).verify({
      rawBody: Buffer.from(raw),
      headers: {
        'x-paybo-signature': header,
        'x-paybo-event-id': 'evt_fixture0001',
        'x-paybo-event-type': 'charge.paid',
      },
      receivedAt: new Date(),
    });
    expect(v.ok).toBe(true);
    const n = normalizeKaiaPayEvent('charge.paid', JSON.parse(raw));
    expect(n.charge?.amountCents).toBe(13900);
    expect(n.charge?.chargeId).toBe(FIXTURE_CHARGE_CREATED.data.chargeId);
  });
});
