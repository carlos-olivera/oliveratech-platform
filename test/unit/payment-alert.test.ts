import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpPaymentAlertSender } from '../../src/adapters/payment-alert/http-sender.js';
import { buildApp } from '../../src/app.js';
import { loadConfig, paymentAlertIsTest, paymentAlertMode } from '../../src/config/env.js';
import { ProviderError } from '../../src/ports/payments.js';
import { createLogger } from '../../src/observability/logger.js';
import type { PaymentAlertPayload } from '../../src/ports/payment-alert.js';
import {
  createHarness,
  type Harness,
  paidCustomer,
  quoteAndCharge,
  TEST_CONTACT_EMAIL,
  TEST_PORTAL_ORIGIN,
} from '../helpers/harness.js';

// Placeholders only: never a real endpoint or secret.
const ALERT_URL = 'https://alerts.example.invalid/hooks/payment';
const ALERT_TOKEN = 'fixture-alert-token-not-a-real-secret';

/** Values the fixtures put into the order that must never reach a log line. */
const PII = [
  'Cliente Prueba',
  '+59100000000',
  '59100000000',
  TEST_CONTACT_EMAIL,
  'cliente@example.com',
  '1000000010',
  'Empresa Cliente Ficticia',
  ALERT_URL,
  'alerts.example.invalid',
  ALERT_TOKEN,
];

type FetchImpl = (url: string, init: RequestInit) => Promise<Response>;

async function alertHarness(fetchImpl: FetchImpl, o: { timeoutMs?: number; test?: boolean } = {}) {
  const fetchSpy = vi.fn(fetchImpl);
  // The sender logs into the harness lines once they exist (same no-PII assertions as everything else).
  let lines: string[] = [];
  const h: Harness = await createHarness({
    paymentAlert: {
      test: o.test ?? true,
      sender: new HttpPaymentAlertSender({
        url: ALERT_URL,
        token: ALERT_TOKEN,
        logger: createLogger({ level: 'debug', sink: (l) => lines.push(l) }),
        timeoutMs: o.timeoutMs,
        fetchImpl: fetchSpy as unknown as typeof fetch,
      }),
    },
  });
  lines = h.logLines;
  return { h, fetchSpy };
}

const ok204: FetchImpl = async () => new Response(null, { status: 204 });
const bodyOf = (fetchSpy: ReturnType<typeof vi.fn>, n = 0) =>
  JSON.parse((fetchSpy.mock.calls[n]![1] as RequestInit).body as string) as PaymentAlertPayload;

function expectNoPiiInLogs(h: Harness) {
  const all = h.logLines.join('\n');
  for (const v of PII) expect(all).not.toContain(v);
}

describe('payment alert webhook: configuration', () => {
  afterEach(() => vi.unstubAllGlobals());
  const base = { DNS_RESOLVER: 'offline' };

  it('is off by default and treats empty variables as unset', () => {
    expect(paymentAlertMode(loadConfig(base))).toBe('disabled');
    const empty = loadConfig({
      ...base,
      OT_PAYMENT_ALERT_WEBHOOK_URL: '',
      OT_PAYMENT_ALERT_WEBHOOK_TOKEN: '',
    });
    expect(empty.OT_PAYMENT_ALERT_WEBHOOK_URL).toBeUndefined();
    expect(empty.OT_PAYMENT_ALERT_WEBHOOK_TOKEN).toBeUndefined();
    expect(paymentAlertMode(empty)).toBe('disabled');
  });

  it('is on with URL + token; one without the other is a disabled no-op (boot does not fail)', () => {
    const both = {
      ...base,
      OT_PAYMENT_ALERT_WEBHOOK_URL: ALERT_URL,
      OT_PAYMENT_ALERT_WEBHOOK_TOKEN: ALERT_TOKEN,
    };
    expect(paymentAlertMode(loadConfig(both))).toBe('enabled');
    expect(paymentAlertMode(loadConfig({ ...base, OT_PAYMENT_ALERT_WEBHOOK_URL: ALERT_URL }))).toBe(
      'disabled_incomplete',
    );
    expect(paymentAlertMode(loadConfig({ ...base, OT_PAYMENT_ALERT_WEBHOOK_TOKEN: ALERT_TOKEN }))).toBe(
      'disabled_incomplete',
    );
    expect(
      paymentAlertMode(
        loadConfig({ ...base, OT_PAYMENT_ALERT_WEBHOOK_URL: ALERT_URL, OT_PAYMENT_ALERT_WEBHOOK_TOKEN: '' }),
      ),
    ).toBe('disabled_incomplete');
  });

  it('validates the URL (https) and the token (16..512 printable chars) without echoing values', () => {
    const msg = (env: Record<string, string>) => {
      try {
        loadConfig({ ...base, ...env });
        return '';
      } catch (e) {
        return (e as Error).message;
      }
    };
    expect(msg({ OT_PAYMENT_ALERT_WEBHOOK_URL: 'http://alerts.example.invalid/x' })).toMatch(
      /OT_PAYMENT_ALERT_WEBHOOK_URL: must be an https URL/,
    );
    const short = msg({ OT_PAYMENT_ALERT_WEBHOOK_TOKEN: 'shortSECRET' });
    expect(short).toMatch(/OT_PAYMENT_ALERT_WEBHOOK_TOKEN/);
    expect(short).not.toContain('shortSECRET');
    expect(msg({ OT_PAYMENT_ALERT_WEBHOOK_TOKEN: 'has a space inside it 0000' })).toMatch(
      /OT_PAYMENT_ALERT_WEBHOOK_TOKEN/,
    );
    expect(msg({ OT_PAYMENT_ALERT_WEBHOOK_TOKEN: 'x'.repeat(513) })).toMatch(
      /OT_PAYMENT_ALERT_WEBHOOK_TOKEN/,
    );
    expect(msg({ OT_PAYMENT_ALERT_WEBHOOK_TOKEN: 'a'.repeat(16) })).toBe('');
  });

  it('flags test alerts: fake provider, pbk_test_ key or sandbox host; live otherwise', () => {
    expect(paymentAlertIsTest(loadConfig(base))).toBe(true);
    const kaia = (key: string, url: string) =>
      paymentAlertIsTest(
        loadConfig({
          ...base,
          PAYMENT_PROVIDER: 'kaia-pay',
          KAIA_PAY_WEBHOOK_SECRET: 'whsec_fixture_not_a_real_secret',
          KAIA_PAY_API_KEY: key,
          KAIA_PAY_BASE_URL: url,
        }),
      );
    expect(kaia('pbk_test_fixture000', 'https://api.pay.example.invalid')).toBe(true);
    expect(kaia(['pbk', 'live', 'fixture000'].join('_'), 'https://sandbox.pay.example.invalid')).toBe(true);
    expect(kaia(['pbk', 'live', 'fixture000'].join('_'), 'https://api.pay.example.invalid')).toBe(false);
  });

  it('boot with only one variable logs one warning and sends nothing', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const lines: string[] = [];
    const app = await buildApp(loadConfig({ ...base, OT_PAYMENT_ALERT_WEBHOOK_URL: ALERT_URL }), {
      logger: createLogger({ sink: (l) => lines.push(l) }),
    });
    await app.close();
    const warns = lines.filter((l) => l.includes('OT_PAYMENT_ALERT_WEBHOOK_TOKEN'));
    expect(warns).toHaveLength(1);
    expect(lines.join('\n')).not.toContain('alerts.example.invalid');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('payment alert webhook: delivery', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('POSTs the alert with the bearer token and the order, customer, billing and product data', async () => {
    const { h, fetchSpy } = await alertHarness(ok204);
    const r = await quoteAndCharge(h);
    expect(r.charge.ok).toBe(true);
    expect(r.charge.data.status).toBe('charge_issued');
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe(ALERT_URL);
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({
      authorization: `Bearer ${ALERT_TOKEN}`,
      'content-type': 'application/json',
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const charge = (await h.repos.charges.getByQuote(r.quoteId))!;
    const body = bodyOf(fetchSpy);
    expect(body).toEqual({
      event: 'charge_issued',
      occurred_at: h.clock.now().toISOString(),
      order_id: r.orderId,
      charge_id: charge.id,
      quote_id: r.quoteId,
      channel: 'whatsapp',
      customer: { name: 'Cliente Prueba', email: TEST_CONTACT_EMAIL, phone: '+59100000000' },
      billing: {
        invoice_requested: true,
        legal_name: 'Empresa Cliente Ficticia S.R.L.',
        document_type: 'NIT',
        document_number: '1000000010',
        complement: null,
      },
      domain: 'example-customer.test',
      product: {
        product_type: 'workspace',
        sku: 'ws-starter',
        plan: h.services.ctx.products.sku('workspace', 'ws-starter').title,
        operation: 'new',
      },
      users: 2,
      term_months: 12,
      amount: charge.amountMinor / 100,
      amount_minor: charge.amountMinor,
      amount_display: expect.stringMatching(/^\S+ \d+\.\d{2}$/),
      currency: charge.currency,
      qr_expires_at: charge.expiresAt!.toISOString(),
      portal_url: `${TEST_PORTAL_ORIGIN}/cuenta/cotizacion/${r.quoteId}`,
      test: true,
    });
    expect(h.logLines.some((l) => l.includes('payment alert delivered'))).toBe(true);
    expectNoPiiInLogs(h);
  });

  it('flags test: false when the context says the provider is live, and has no portal link with the portal off', async () => {
    const fetchSpy = vi.fn(ok204);
    const h = await createHarness({
      accounts: { portalEnabled: false },
      paymentAlert: {
        test: false,
        sender: new HttpPaymentAlertSender({
          url: ALERT_URL,
          token: ALERT_TOKEN,
          logger: createLogger({ sink: () => undefined }),
          fetchImpl: fetchSpy as unknown as typeof fetch,
        }),
      },
    });
    await quoteAndCharge(h, { lead: { channel: 'email', handle: 'comprador@example.com' }, billing: null });
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    const body = bodyOf(fetchSpy);
    expect(body.test).toBe(false);
    expect(body.portal_url).toBeNull();
    expect(body.channel).toBe('email');
    expect(body.customer.email).toBe('comprador@example.com');
  });

  it('is a no-op when unset: no network call and no extra reads', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const countReads = (h: Harness) => {
      const n = { leads: 0, billing: 0 };
      const leads = h.repos.leads.get.bind(h.repos.leads);
      const billing = h.repos.billingIdentities.get.bind(h.repos.billingIdentities);
      h.repos.leads.get = (id) => (n.leads++, leads(id));
      h.repos.billingIdentities.get = (id) => (n.billing++, billing(id));
      return n;
    };
    const off = await createHarness();
    const offReads = countReads(off);
    const r = await quoteAndCharge(off);
    expect(r.charge.data.status).toBe('charge_issued');

    const { h: on, fetchSpy: onFetch } = await alertHarness(ok204);
    const onReads = countReads(on);
    await quoteAndCharge(on);
    await vi.waitFor(() => expect(onFetch).toHaveBeenCalledTimes(1));

    expect(fetchSpy).not.toHaveBeenCalled();
    // The only difference between the two runs is the alert's own reads.
    expect(onReads.leads).toBe(offReads.leads + 1);
    expect(onReads.billing).toBe(offReads.billing + 1);
  });

  it.each([
    ['network error', (async () => Promise.reject(new TypeError('fetch failed'))) as FetchImpl, 'network'],
    ['HTTP 500', (async () => new Response('upstream says no', { status: 500 })) as FetchImpl, 'http_500'],
    ['HTTP 401', (async () => new Response(null, { status: 401 })) as FetchImpl, 'http_401'],
    [
      'timeout',
      ((_url, init) =>
        new Promise((_, reject) =>
          init.signal!.addEventListener('abort', () => reject(init.signal!.reason)),
        )) as FetchImpl,
      'network',
    ],
  ])('%s: the charge is still issued and the log carries ids only', async (_name, impl, outcome) => {
    const { h, fetchSpy } = await alertHarness(impl, { timeoutMs: 20 });
    const r = await quoteAndCharge(h);
    expect(r.charge.ok).toBe(true);
    expect(r.charge.data.status).toBe('charge_issued');
    await vi.waitFor(() =>
      expect(h.logLines.some((l) => l.includes('payment alert not delivered'))).toBe(true),
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const line = JSON.parse(h.logLines.find((l) => l.includes('payment alert not delivered'))!);
    expect(line).toMatchObject({ orderId: r.orderId, outcome });
    expect(line.chargeId).toMatch(/\S/);
    expect((await h.repos.orders.get(r.orderId))!.state).toBe('charge_issued');
    expectNoPiiInLogs(h);
  });

  it('never delays the charge response: a webhook that never answers does not block issue_charge', async () => {
    const { h, fetchSpy } = await alertHarness(() => new Promise<Response>(() => undefined));
    const r = await quoteAndCharge(h);
    expect(r.charge.data.status).toBe('charge_issued');
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
  });

  it('a failure while building or sending the alert never reaches the charge', async () => {
    const { h, fetchSpy } = await alertHarness(ok204);
    // Break only the alert's contact read (after the order is charge_issued); the message carries PII.
    const original = h.repos.orderContacts.get.bind(h.repos.orderContacts);
    h.repos.orderContacts.get = async (orderId) => {
      if ((await h.repos.orders.get(orderId))?.state === 'charge_issued')
        throw new Error(`db down for ${TEST_CONTACT_EMAIL}`);
      return original(orderId);
    };
    const r = await quoteAndCharge(h);
    expect(r.charge.data.status).toBe('charge_issued');
    await vi.waitFor(() => expect(h.logLines.some((l) => l.includes('payment alert failed'))).toBe(true));
    expect(fetchSpy).not.toHaveBeenCalled();
    expectNoPiiInLogs(h);

    // A sender that throws synchronously.
    const h2 = await createHarness({
      paymentAlert: {
        test: true,
        sender: {
          send: () => {
            throw new Error('boom');
          },
        },
      },
    });
    const r2 = await quoteAndCharge(h2);
    expect(r2.charge.data.status).toBe('charge_issued');
    await vi.waitFor(() => expect(h2.logLines.some((l) => l.includes('payment alert failed'))).toBe(true));
  });

  it('is not sent again when the existing QR is reused', async () => {
    const { h, fetchSpy } = await alertHarness(ok204);
    const r = await quoteAndCharge(h);
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    const again = await h.call('sales', 'issue_charge', { quote_id: r.quoteId });
    expect(again.ok).toBe(true);
    const direct = await h.services.charges.issueCharge(r.quoteId);
    expect(direct).toMatchObject({ status: 'charge_issued', reused: true });
    await new Promise((res) => setTimeout(res, 20));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('is not sent when the provider reports the charge as already paid, nor on a provider failure', async () => {
    const { h, fetchSpy } = await alertHarness(ok204);
    h.provider.chargeOverride = { status: 'paid' };
    const paid = await quoteAndCharge(h);
    expect(paid.charge.ok).toBe(true);
    expect(JSON.stringify(paid.charge.data)).toContain('awaiting_payment_confirmation');

    const { h: h2, fetchSpy: fetch2 } = await alertHarness(ok204);
    h2.provider.nextErrors.push(new ProviderError('MERCHANT_INACTIVE', 'inactive', 403));
    const failed = await quoteAndCharge(h2);
    expect(failed.charge.ok).toBe(false);

    await new Promise((res) => setTimeout(res, 20));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(fetch2).not.toHaveBeenCalled();
  });

  it('reports channel "portal" when the customer generated the QR in "Mi cuenta"', async () => {
    const { h, fetchSpy } = await alertHarness(ok204);
    const c = await paidCustomer(h, { termMonths: 12 });
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    expect(bodyOf(fetchSpy, 0).channel).toBe('email');
    const q = await h.services.accounts.createRenewalQuote({
      customerId: c.customer.id,
      subscriptionId: c.subscription!.id,
      agentId: 'x',
    });
    const r = await h.services.accounts.acceptAndCharge({ customerId: c.customer.id, quoteId: q.quote.id });
    expect(r).toMatchObject({ status: 'charge_issued', reused: false });
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));
    const body = bodyOf(fetchSpy, 1);
    expect(body).toMatchObject({
      channel: 'portal',
      quote_id: q.quote.id,
      product: { operation: 'renewal' },
      portal_url: `${TEST_PORTAL_ORIGIN}/cuenta/cotizacion/${q.quote.id}`,
    });
    expectNoPiiInLogs(h);
  });
});
