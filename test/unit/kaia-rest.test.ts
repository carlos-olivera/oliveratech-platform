import { describe, expect, it } from 'vitest';
import {
  KaiaPayRestProvider,
  parseKaiaPayLimits,
} from '../../src/adapters/payments/kaia-pay/rest-provider.js';
import { ProviderError } from '../../src/ports/payments.js';

const API_KEY = 'pbk_test_FIXTUREKEY000000';
const BASE = 'https://sandbox.pay.kaialatam.com';

interface Captured {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

function mockFetch(status: number, payload: unknown, captured: Captured[]): typeof fetch {
  return (async (url: string | URL, init?: RequestInit) => {
    captured.push({
      url: String(url),
      method: init?.method ?? 'GET',
      headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)),
      body: init?.body as string | undefined,
    });
    return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

const chargeResponse = (o: Record<string, unknown> = {}) => ({
  ok: true,
  data: {
    chargeId: 'ch_fixture123',
    reference: 'KPY-0123456789ABCDEF',
    status: 'qr_issued',
    amount: 15.93,
    amountCents: 1593,
    currency: 'BOB',
    expiresAt: '2026-03-10T12:15:00.000Z',
    qr: { payload: 'QR-PAYLOAD-FIXTURE', imagePngBase64: 'iVBORw0KGgoFIXTURE' },
    qr_image_url: 'https://sandbox.pay.kaialatam.com/fixture/qr.png',
    qr_page_url: 'https://sandbox.pay.kaialatam.com/fixture/qr',
    ...o,
  },
});

const req = {
  quoteId: 'quo_000001',
  orderId: 'ord_000001',
  amountMinor: 1593,
  currency: 'BOB',
  description: 'Pedido 000001',
  idempotencyKey: 'oat-q-0123456789abcdef', // gitleaks:allow (idempotency key fixture)
};

describe('KaiaPayRestProvider.createCharge', () => {
  it('sends Bearer API key, Idempotency-Key and an exact 2-decimal BOB amount; one-time QR', async () => {
    const cap: Captured[] = [];
    const p = new KaiaPayRestProvider({
      baseUrl: BASE,
      apiKey: API_KEY,
      fetchImpl: mockFetch(201, chargeResponse(), cap),
    });
    const c = await p.createCharge(req);
    expect(cap[0]?.url).toBe(`${BASE}/v1/charges`);
    expect(cap[0]?.method).toBe('POST');
    expect(cap[0]?.headers.authorization).toBe(`Bearer ${API_KEY}`);
    expect(cap[0]?.headers['idempotency-key']).toBe(req.idempotencyKey);
    expect(cap[0]?.body).toContain('"amount":15.93');
    const body = JSON.parse(cap[0]?.body ?? '{}');
    expect(body).toMatchObject({
      amount: 15.93,
      usoUnico: true,
      externalReference: 'quo_000001',
      description: 'Pedido 000001',
    });
    expect(body.glosa).toBeUndefined();
    expect(c).toMatchObject({
      providerChargeId: 'ch_fixture123',
      reference: 'KPY-0123456789ABCDEF',
      amountMinor: 1593,
      amountCents: 1593,
      currency: 'BOB',
    });
    // QR data passed through exactly.
    expect(c.qr).toEqual({
      payload: 'QR-PAYLOAD-FIXTURE',
      imagePngBase64: 'iVBORw0KGgoFIXTURE',
      imageUrl: 'https://sandbox.pay.kaialatam.com/fixture/qr.png',
      pageUrl: 'https://sandbox.pay.kaialatam.com/fixture/qr',
    });
  });

  it.each([
    [1, '"amount":0.01'],
    [10, '"amount":0.1'],
    [100, '"amount":1'],
    [9999, '"amount":99.99'],
    [123456789, '"amount":1234567.89'],
  ])('amount %i minor serializes exactly (%s)', async (minor, expected) => {
    const cap: Captured[] = [];
    const p = new KaiaPayRestProvider({
      baseUrl: BASE,
      apiKey: API_KEY,
      fetchImpl: mockFetch(201, chargeResponse({ amount: minor / 100, amountCents: minor }), cap),
    });
    await p.createCharge({ ...req, amountMinor: minor });
    expect(cap[0]?.body).toContain(expected);
  });

  it('maps 409 IDEMPOTENCY_KEY_REUSED / IDEMPOTENCY_IN_PROGRESS to ProviderError codes', async () => {
    for (const code of ['IDEMPOTENCY_KEY_REUSED', 'IDEMPOTENCY_IN_PROGRESS']) {
      const p = new KaiaPayRestProvider({
        baseUrl: BASE,
        apiKey: API_KEY,
        fetchImpl: mockFetch(409, { ok: false, error: { code, message: 'x' } }, []),
      });
      const err = await p.createCharge(req).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as ProviderError).providerCode).toBe(code);
      expect((err as ProviderError).httpStatus).toBe(409);
    }
  });

  it('rejects non-BOB currency, bad keys and invalid idempotency keys before calling the provider', async () => {
    const cap: Captured[] = [];
    const p = new KaiaPayRestProvider({
      baseUrl: BASE,
      apiKey: API_KEY,
      fetchImpl: mockFetch(201, chargeResponse(), cap),
    });
    await expect(p.createCharge({ ...req, currency: 'USD' })).rejects.toThrow(/BOB only/);
    await expect(p.createCharge({ ...req, idempotencyKey: 'short' })).rejects.toThrow(/8–64/);
    expect(cap).toHaveLength(0);
    expect(() => new KaiaPayRestProvider({ baseUrl: BASE, apiKey: 'sk_wrong' })).toThrow();
  });

  it('rejects malformed provider payloads (fail closed)', async () => {
    const p = new KaiaPayRestProvider({
      baseUrl: BASE,
      apiKey: API_KEY,
      fetchImpl: mockFetch(201, chargeResponse({ reference: 'NOT-KPY' }), []),
    });
    await expect(p.createCharge(req)).rejects.toMatchObject({ providerCode: 'INVALID_RESPONSE' });
    const q = new KaiaPayRestProvider({
      baseUrl: BASE,
      apiKey: API_KEY,
      fetchImpl: mockFetch(200, { weird: true }, []),
    });
    await expect(q.createCharge(req)).rejects.toMatchObject({ providerCode: 'INVALID_RESPONSE' });
  });

  it('never includes the API key in error messages', async () => {
    const failing = (async () => {
      throw new Error(`connect ECONNREFUSED with ${API_KEY}`);
    }) as unknown as typeof fetch;
    const p = new KaiaPayRestProvider({ baseUrl: BASE, apiKey: API_KEY, fetchImpl: failing });
    const err = (await p.createCharge(req).catch((e: unknown) => e)) as Error;
    expect(err.message).not.toContain(API_KEY);
  });
});

describe('KaiaPayRestProvider read endpoints', () => {
  it('payment status uses exactly one of chargeId/reference and is informational', async () => {
    const cap: Captured[] = [];
    const p = new KaiaPayRestProvider({
      baseUrl: BASE,
      apiKey: API_KEY,
      fetchImpl: mockFetch(
        200,
        { ok: true, data: { status: 'paid', paid: true, paidAt: null, amountCents: 1593, currency: 'BOB' } },
        cap,
      ),
    });
    const s = await p.getPaymentStatus({ chargeId: 'ch_fixture123' });
    expect(cap[0]?.url).toBe(`${BASE}/v1/payments/status?chargeId=ch_fixture123`);
    expect(s.paid).toBe(true);
    await p.getPaymentStatus({ reference: 'KPY-0123456789ABCDEF' });
    expect(cap[1]?.url).toBe(`${BASE}/v1/payments/status?reference=KPY-0123456789ABCDEF`);
  });

  it('cancel requires an Idempotency-Key header', async () => {
    const cap: Captured[] = [];
    const p = new KaiaPayRestProvider({
      baseUrl: BASE,
      apiKey: API_KEY,
      fetchImpl: mockFetch(200, { ok: true, data: { status: 'cancel_requested' } }, cap),
    });
    await p.cancelCharge('ch_fixture123', 'oat-cancel-0123456789');
    expect(cap[0]?.url).toBe(`${BASE}/v1/charges/ch_fixture123/cancel`);
    expect(cap[0]?.headers['idempotency-key']).toBe('oat-cancel-0123456789');
  });
});

describe('limits parser (undocumented shape → tolerant, fail closed)', () => {
  // Fixtures only: the beta defaults mentioned in provider docs are NOT hardcoded anywhere.
  it.each([
    [{ perChargeMax: 100, rolling7d: { max: 500, used: 120 } }, 10000, 38000],
    [{ limits: { perChargeMaxCents: 10000, rolling7d: { remainingCents: 2500 } } }, 10000, 2500],
    [{ maxPerCharge: '100.00', window: { remaining: '75.50' } }, 10000, 7550],
    [{ perCharge: { amount: 100 }, weekly: { limit: 500, used: 600 } }, 10000, 0],
  ])('parses %j', (data, per, remaining) => {
    const l = parseKaiaPayLimits(data);
    expect(l.perChargeMaxMinor).toBe(per);
    expect(l.windowRemainingMinor).toBe(remaining);
  });

  it.each([
    null,
    [],
    {},
    { perChargeMax: 100 },
    { rolling7d: { remaining: 5 } },
    { perChargeMax: 'abc', rolling7d: { remaining: 1 } },
    { perChargeMax: 1.234, rolling7d: { remaining: 1 } },
  ])('throws (fail closed) on %j', (data) => {
    expect(() => parseKaiaPayLimits(data)).toThrow();
  });

  // Documented shape of the provider's GET /v1/limits (flat fields + a `cents` object). Generic figures.
  it.each([
    [
      {
        currency: 'BOB',
        perTx: '1000.00',
        weeklyLimit: '2000.00',
        weeklyUsed: '150.50',
        weeklyRemaining: '1849.50',
        cents: {
          perTxCents: 100000,
          weeklyLimitCents: 200000,
          weeklyUsedCents: 15050,
          weeklyRemainingCents: 184950,
        },
        windowDays: 7,
        demoEndsAt: null,
        status: 'active',
      },
      100000,
      184950,
    ],
    // Same shape without the `cents` object: decimal strings.
    [
      {
        currency: 'BOB',
        perTx: '1000.00',
        weeklyLimit: '2000.00',
        weeklyUsed: '150.50',
        weeklyRemaining: '1849.50',
      },
      100000,
      184950,
    ],
    // Without `weeklyRemaining`: weeklyLimit − weeklyUsed (never below 0).
    [{ perTx: '1000.00', weeklyLimit: '2000.00', weeklyUsed: '150.50' }, 100000, 184950],
    [{ perTx: '1000.00', weeklyLimit: '2000.00', weeklyUsed: '2500.00' }, 100000, 0],
    // Only the `cents` object.
    [{ cents: { perTxCents: 100000, weeklyRemainingCents: 184950 } }, 100000, 184950],
  ])('parses the documented flat shape %j', (data, per, remaining) => {
    const l = parseKaiaPayLimits(data);
    expect(l.perChargeMaxMinor).toBe(per);
    expect(l.windowRemainingMinor).toBe(remaining);
  });

  it.each([
    { perTx: '1000.00' },
    { weeklyRemaining: '10.00' },
    { perTx: 'abc', weeklyRemaining: '10.00' },
    { cents: { perTxCents: 100000 } },
  ])('still fails closed on the flat shape %j when a limit is missing or invalid', (data) => {
    expect(() => parseKaiaPayLimits(data)).toThrow();
  });

  it('provider getLimits propagates parse failures', async () => {
    const p = new KaiaPayRestProvider({
      baseUrl: BASE,
      apiKey: API_KEY,
      fetchImpl: mockFetch(200, { ok: true, data: { something: 'else' } }, []),
    });
    await expect(p.getLimits()).rejects.toThrow();
  });
});
