import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { HttpFinanceWebhookSender } from '../../src/adapters/reseller-provider/finance-webhook.js';
import {
  HttpResellerProviderClient,
  parseRcAddOrder,
  parseRcBalance,
  rcDecimalToMinorFloor,
} from '../../src/adapters/reseller-provider/http-client.js';
import { buildRcSettings } from '../../src/app.js';
import { loadConfig } from '../../src/config/env.js';
import {
  FINANCE_DELIVERY_HEADER,
  FINANCE_EVENT_HEADER,
  FINANCE_SIGNATURE_HEADER,
  type FinanceWebhookPayload,
  verifyFinanceSignature,
} from '../../src/domain/rc-balance.js';
import {
  bearerMatches,
  createHttpServer,
  RC_RELEASE_ROUTE,
  type HttpOptions,
} from '../../src/http/server.js';
import { AgentTokenAuthenticator } from '../../src/mcp/auth.js';
import { createLogger, redact, redactString } from '../../src/observability/logger.js';
import { RcUnavailableError } from '../../src/ports/reseller-provider.js';
import { createHarness } from '../helpers/harness.js';

/** Fixture credentials — not real secrets of any system. */
const RC_KEY = 'rc-api-key-fixture-not-real-000';
const RC_USER = '123456';
const HOOK_SECRET = 'finance-webhook-secret-fixture-not-real-0000';
const RELEASE_TOKEN = 'release-token-fixture-not-a-real-secret-0000';

function recordingLogger() {
  const lines: string[] = [];
  return { lines, logger: createLogger({ level: 'debug', sink: (l) => lines.push(l) }) };
}

type Call = { url: string; init: RequestInit };
function fakeFetch(responses: Array<() => Response | Promise<Response>>) {
  const calls: Call[] = [];
  let i = 0;
  const impl = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const r = responses[Math.min(i++, responses.length - 1)];
    return (r as () => Response)();
  }) as typeof fetch;
  return { calls, impl };
}
const jsonRes = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('reseller provider HTTP client (fake fetch; never the real API)', () => {
  const client = (impl: typeof fetch, logger = recordingLogger().logger) =>
    new HttpResellerProviderClient({
      baseUrl: 'https://rc-proxy.example.bo/',
      authUserId: RC_USER,
      apiKey: RC_KEY,
      region: 'gbl',
      logger,
      fetchImpl: impl,
    });

  it('parses RC decimals defensively (floored to the cent)', () => {
    expect(rcDecimalToMinorFloor('123.456')).toBe(12345);
    expect(rcDecimalToMinorFloor(10)).toBe(1000);
    expect(rcDecimalToMinorFloor('-12.6')).toBe(-1260);
    expect(rcDecimalToMinorFloor('1e5')).toBeNull();
    expect(rcDecimalToMinorFloor(null)).toBeNull();
    expect(parseRcBalance({ availablebalance: '99.99', sellingcurrencybalance: '1' })).toBe(9999);
    expect(
      parseRcBalance({
        sellingcurrencybalance: '120.50',
        lockedbalance: '20.25',
        sellingcurrencysymbol: 'USD',
      }),
    ).toBe(10025);
    for (const bad of [
      null,
      [],
      {},
      { status: 'ERROR' },
      { sellingcurrencybalance: 'x' },
      { availablebalance: '5', sellingcurrencysymbol: 'INR' },
    ])
      expect(() => parseRcBalance(bad)).toThrow(RcUnavailableError);
    expect(parseRcAddOrder({ entityid: 4321, sellingamount: '-12.60' })).toEqual({
      ok: true,
      rcOrderId: '4321',
      debitUsdMinor: 1260,
    });
    expect(parseRcAddOrder({ status: 'ERROR', message: 'whatever' })).toEqual({
      ok: false,
      reason: 'rc_rejected',
    });
    expect(parseRcAddOrder({ actionstatus: 'Failed', entityid: '1' })).toEqual({
      ok: false,
      reason: 'rc_rejected',
    });
    expect(parseRcAddOrder('<html>')).toEqual({ ok: false, reason: 'rc_unavailable' });
    expect(parseRcAddOrder({ entityid: 'bad id with spaces' })).toEqual({
      ok: false,
      reason: 'rc_unavailable',
    });
  });

  it('balance: GET on the configurable base URL; credentials never logged; failures fail closed', async () => {
    const { lines, logger } = recordingLogger();
    const ok = fakeFetch([() => jsonRes(200, { sellingcurrencybalance: '250.00', lockedbalance: '0' })]);
    expect(await client(ok.impl, logger).getBalance()).toEqual({ availableUsdMinor: 25_000 });
    const u = new URL(ok.calls[0]?.url as string);
    expect(`${u.origin}${u.pathname}`).toBe('https://rc-proxy.example.bo/api/billing/reseller-balance.json');
    expect(u.searchParams.get('auth-userid')).toBe(RC_USER);
    expect(ok.calls[0]?.init.method).toBe('GET');

    const failures: Array<() => Response | Promise<Response>> = [
      () => jsonRes(500, { status: 'ERROR' }),
      () => new Response('not json', { status: 200 }),
      () => jsonRes(200, { unexpected: true }),
      () => Promise.reject(new Error(`connect ECONNREFUSED ${ok.calls[0]?.url}`)),
    ];
    for (const f of failures) {
      await expect(client(fakeFetch([f]).impl, logger).getBalance()).rejects.toBeInstanceOf(
        RcUnavailableError,
      );
    }
    const all = lines.join('\n');
    expect(all).not.toContain(RC_KEY);
    expect(all).not.toContain(RC_USER);
  });

  it('order: POST form with the RC parameters (credentials in the body, not the URL)', async () => {
    const { lines, logger } = recordingLogger();
    const f = fakeFetch([() => jsonRes(200, { entityid: '777', actionstatus: 'Success' })]);
    const r = await client(f.impl, logger).addWorkspaceOrder({
      orderId: 'ord_fixture_1',
      domain: 'example.bo',
      seats: 3,
      months: 12,
      planId: 'plan-fx-1',
      customerId: '1000001',
    });
    expect(r).toEqual({ ok: true, rcOrderId: '777' });
    const call = f.calls[0] as Call;
    expect(call.url).toBe('https://rc-proxy.example.bo/api/gapps/gbl/add.json');
    expect(call.url).not.toContain(RC_KEY);
    expect(call.init.method).toBe('POST');
    expect(Object.fromEntries(new URLSearchParams(String(call.init.body)))).toEqual({
      'auth-userid': RC_USER,
      'api-key': RC_KEY,
      'domain-name': 'example.bo',
      months: '12',
      'no-of-accounts': '3',
      'customer-id': '1000001',
      'plan-id': 'plan-fx-1',
      'invoice-option': 'NoInvoice',
    });
    // No answer (timeout/network) or a 5xx: outcome unknown → fail closed for humans.
    const timeout = fakeFetch([() => Promise.reject(new DOMException('aborted', 'TimeoutError'))]);
    expect(await client(timeout.impl, logger).addWorkspaceOrder({ ...rq() })).toEqual({
      ok: false,
      reason: 'rc_unavailable',
    });
    const e5 = fakeFetch([() => jsonRes(502, { entityid: '1' })]);
    expect(await client(e5.impl, logger).addWorkspaceOrder({ ...rq() })).toEqual({
      ok: false,
      reason: 'rc_unavailable',
    });
    const refused = fakeFetch([() => jsonRes(500, { status: 'ERROR', message: 'Insufficient funds' })]);
    expect(await client(refused.impl, logger).addWorkspaceOrder({ ...rq() })).toEqual({
      ok: false,
      reason: 'rc_rejected',
    });
    expect(lines.join('\n')).not.toContain(RC_KEY);
  });
});

const rq = () => ({
  orderId: 'ord_fixture_2',
  domain: 'example.bo',
  seats: 1,
  months: 1,
  planId: 'plan-fx-1',
  customerId: '1000001',
});

describe('finance webhook (HMAC-SHA256, one retry max)', () => {
  const payload: FinanceWebhookPayload = {
    event: 'rc.balance.low',
    delivery_id: 'a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d',
    occurred_at: '2026-03-10T12:00:00.000Z',
    order: null,
    balance: {
      rc_balance_usd: '40.00',
      reserved_usd: '0.00',
      available_usd: '40.00',
      shortfall_usd: '8.00',
      low_threshold_usd: '48.00',
    },
    billing_name: null,
  };
  const now = () => new Date('2026-03-10T12:00:00.000Z');
  const sender = (impl: typeof fetch, logger = recordingLogger().logger) =>
    new HttpFinanceWebhookSender({
      url: 'https://finance-agent.example.bo/hooks/ot',
      secret: HOOK_SECRET,
      logger,
      now,
      retryDelayMs: 0,
      fetchImpl: impl,
    });

  it('signs t=<unix>,v1=<hex HMAC of "<t>.<rawBody>">; the receiver can verify it', async () => {
    const { lines, logger } = recordingLogger();
    const f = fakeFetch([() => new Response(null, { status: 204 })]);
    const r = await sender(f.impl, logger).send('rc.balance.low', payload);
    expect(r).toEqual({ ok: true, deliveryId: payload.delivery_id, status: 'http_204' });
    const headers = f.calls[0]?.init.headers as Record<string, string>;
    const raw = String(f.calls[0]?.init.body);
    expect(JSON.parse(raw)).toEqual(payload);
    expect(headers[FINANCE_EVENT_HEADER]).toBe('rc.balance.low');
    expect(headers[FINANCE_DELIVERY_HEADER]).toBe(payload.delivery_id);
    const sig = headers[FINANCE_SIGNATURE_HEADER] as string;
    expect(sig).toMatch(/^t=1773144000,v1=[0-9a-f]{64}$/);
    expect(verifyFinanceSignature(HOOK_SECRET, sig, raw, 1773144000)).toBe(true);
    expect(verifyFinanceSignature(HOOK_SECRET, sig, raw.replace('40.00', '41.00'), 1773144000)).toBe(false);
    expect(verifyFinanceSignature('another-secret-fixture-000000000000000', sig, raw, 1773144000)).toBe(
      false,
    );
    expect(verifyFinanceSignature(HOOK_SECRET, sig, raw, 1773144000 + 301)).toBe(false);
    expect(verifyFinanceSignature(HOOK_SECRET, 'garbage', raw, 1773144000)).toBe(false);
    const all = lines.join('\n');
    expect(all).toContain(payload.delivery_id);
    expect(all).not.toContain(HOOK_SECRET);
    expect(all).not.toContain('finance-agent.example.bo');
    expect(all).not.toContain(sig.slice(-64));
  });

  it('retries once on 5xx / network errors, never on 4xx, never more than once', async () => {
    const twice = fakeFetch([() => jsonRes(503, {}), () => jsonRes(200, {})]);
    expect((await sender(twice.impl).send('rc.balance.low', payload)).ok).toBe(true);
    expect(twice.calls).toHaveLength(2);
    const storm = fakeFetch([() => jsonRes(503, {})]);
    expect(await sender(storm.impl).send('rc.balance.low', payload)).toMatchObject({
      ok: false,
      status: 'http_503',
    });
    expect(storm.calls).toHaveLength(2);
    const bad = fakeFetch([() => jsonRes(400, {})]);
    expect((await sender(bad.impl).send('rc.balance.low', payload)).ok).toBe(false);
    expect(bad.calls).toHaveLength(1);
    const net = fakeFetch([() => Promise.reject(new Error('socket hang up')), () => jsonRes(200, {})]);
    expect((await sender(net.impl).send('rc.balance.low', payload)).ok).toBe(true);
    expect(net.calls).toHaveLength(2);
  });

  it('times out (5 s by default, configurable) and gives up after one retry', async () => {
    const hang = (async (_u: string | URL, init?: RequestInit) =>
      new Promise<Response>((_r, reject) =>
        init?.signal?.addEventListener('abort', () => reject(new DOMException('timeout', 'TimeoutError'))),
      )) as typeof fetch;
    const s = new HttpFinanceWebhookSender({
      url: 'https://finance-agent.example.bo/hooks/ot',
      secret: HOOK_SECRET,
      logger: recordingLogger().logger,
      now,
      timeoutMs: 20,
      retryDelayMs: 0,
      fetchImpl: hang,
    });
    expect(await s.send('rc.balance.low', payload)).toMatchObject({ ok: false, status: 'network' });
  });
});

describe('RC configuration', () => {
  const prod = {
    NODE_ENV: 'production',
    STORAGE: 'postgres',
    DATABASE_URL: 'postgres://u:p@db/x',
    PAYMENT_PROVIDER: 'kaia-pay',
    KAIA_PAY_BASE_URL: 'https://sandbox.pay.kaialatam.com',
    KAIA_PAY_API_KEY: 'pbk_test_REPLACE_ME_FIXTURE',
    KAIA_PAY_WEBHOOK_SECRET: 'whsec_REPLACE_ME_FIXTURE',
    PRICE_SOURCE: 'db',
  };

  it('inert by default, with the documented defaults', () => {
    const c = loadConfig({});
    expect(c.OT_RC_ENABLED).toBe(false);
    expect(c.OT_RC_API_BASE_URL).toBe('https://httpapi.com');
    expect(c.OT_RC_REGION).toBe('gbl');
    expect(c.OT_RC_BALANCE_MARGIN_PCT).toBe(5);
    expect(c.OT_RC_MAX_ORDER_USD).toBe(150);
    expect(c.OT_RC_MAX_DAY_USD).toBe(250);
    expect(c.OT_RC_LOW_BALANCE_USD).toBeUndefined();
    expect(c.OT_BUSINESS_HOURS_WEEKDAY).toBe('08:00-18:00');
    expect(c.OT_BUSINESS_HOURS_SATURDAY).toBe('08:00-16:00');
    expect(c.OT_FINANCE_RELEASE_TOKEN).toBeUndefined();
    expect(
      loadConfig({ OT_RC_ENABLED: 'false', OT_FINANCE_ALERT_EMAIL: '' }).OT_FINANCE_ALERT_EMAIL,
    ).toBeUndefined();
  });

  it('production with OT_RC_ENABLED=true requires credentials, customer id and plan map', () => {
    expect(() => loadConfig({ ...prod, OT_RC_ENABLED: 'true' })).toThrow(
      /OT_RC_AUTH_USERID[\s\S]*OT_RC_API_KEY[\s\S]*OT_RC_CUSTOMER_ID[\s\S]*OT_RC_PLAN_MAP_JSON/,
    );
    const c = loadConfig({
      ...prod,
      OT_RC_ENABLED: 'true',
      OT_RC_AUTH_USERID: RC_USER,
      OT_RC_API_KEY: RC_KEY,
      OT_RC_CUSTOMER_ID: '1000001',
      OT_RC_PLAN_MAP_JSON: '{"ws-starter":"plan-fx-1"}',
    });
    expect(c.OT_RC_PLAN_MAP_JSON).toEqual({ 'ws-starter': 'plan-fx-1' });
  });

  it('rejects bad values without echoing them (placeholder tokens, half-configured webhook, invalid JSON)', () => {
    let msg = '';
    try {
      loadConfig({
        OT_FINANCE_RELEASE_TOKEN: 'REPLACE_ME',
        OT_GROKBOT_FINANCE_WEBHOOK_URL: 'https://finance-agent.example.bo/hooks/ot',
        OT_RC_COST_TABLE_JSON: '{"ws-starter": SECRETCOST',
        OT_RC_API_BASE_URL: 'http://plain.example.bo',
        OT_BUSINESS_HOURS_WEEKDAY: '18:00-08:00',
        OT_FINANCE_ALERT_EMAIL: 'not-an-address',
      });
    } catch (e) {
      msg = (e as Error).message;
    }
    for (const k of [
      'OT_FINANCE_RELEASE_TOKEN',
      'OT_RC_COST_TABLE_JSON',
      'OT_RC_API_BASE_URL',
      'OT_BUSINESS_HOURS_WEEKDAY',
      'OT_FINANCE_ALERT_EMAIL',
    ])
      expect(msg).toContain(k);
    expect(msg).not.toContain('SECRETCOST');
    expect(msg).not.toContain('REPLACE_ME');
    // Cross-field rule (checked once every field is valid): URL and secret go together.
    expect(() =>
      loadConfig({ OT_GROKBOT_FINANCE_WEBHOOK_URL: 'https://finance-agent.example.bo/hooks/ot' }),
    ).toThrow(/OT_GROKBOT_FINANCE_WEBHOOK_SECRET/);
    expect(() => loadConfig({ OT_GROKBOT_FINANCE_WEBHOOK_SECRET: HOOK_SECRET })).toThrow(
      /OT_GROKBOT_FINANCE_WEBHOOK_URL/,
    );
  });

  it('settings: low-balance threshold derived from ws-standard (2 × 12 months), else USD 100, else explicit', () => {
    const logger = recordingLogger().logger;
    const base = { OT_RC_ENABLED: 'true' };
    const derived = buildRcSettings(
      loadConfig({ ...base, OT_RC_COST_TABLE_JSON: '{"ws-standard":600}' }),
      logger,
      () => new Date(),
    );
    expect(derived.lowBalanceUsdMinor).toBe(14_400);
    expect(buildRcSettings(loadConfig(base), logger, () => new Date()).lowBalanceUsdMinor).toBe(10_000);
    const explicit = buildRcSettings(
      loadConfig({ ...base, OT_RC_LOW_BALANCE_USD: '75.5', OT_BUSINESS_HOURS_SATURDAY: 'closed' }),
      logger,
      () => new Date(),
    );
    expect(explicit.lowBalanceUsdMinor).toBe(7550);
    expect(explicit.calendar[6]).toBeUndefined();
    expect(explicit.maxOrderUsdMinor).toBe(15_000);
    expect(explicit.webhook).toBeNull();
  });

  it('logger redacts RC credentials in strings and keys', () => {
    expect(redactString(`GET /api/x.json?auth-userid=${RC_USER}&api-key=${RC_KEY}`)).toBe(
      'GET /api/x.json?auth-userid=[REDACTED]&api-key=[REDACTED]',
    );
    expect(redact({ 'api-key': RC_KEY, authUserId: RC_USER, hmac: 'abc' })).toEqual({
      'api-key': '[REDACTED]',
      authUserId: '[REDACTED]',
      hmac: '[REDACTED]',
    });
  });
});

describe('POST /admin/rc/release-pending', () => {
  async function start(o: { rc?: boolean; release?: HttpOptions['rcRelease'] } = {}) {
    const h = await createHarness(o.rc === false ? {} : { rc: { balanceUsdMinor: 0 } });
    const server = createHttpServer({
      services: h.services,
      executor: h.executor,
      authenticator: new AgentTokenAuthenticator(h.repos.agents),
      logger: h.logger,
      options: {
        mcpMaxBodyBytes: 64 * 1024,
        webhookMaxBodyBytes: 8 * 1024,
        webhookPath: '/webhooks/payments/kaia-pay',
        rcRelease:
          o.release === undefined
            ? { token: RELEASE_TOKEN, ratePerMinute: 100, trustProxy: false }
            : o.release,
      },
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${RC_RELEASE_ROUTE}`;
    return { h, url, close: () => new Promise<void>((r) => server.close(() => r())) };
  }
  const post = (url: string, body?: string, token: string | null = RELEASE_TOKEN) =>
    fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token !== null ? { authorization: `Bearer ${token}` } : {}),
      },
      ...(body !== undefined ? { body } : {}),
    });

  it('constant-time bearer check', () => {
    expect(bearerMatches(`Bearer ${RELEASE_TOKEN}`, RELEASE_TOKEN)).toBe(true);
    expect(bearerMatches(`Bearer ${RELEASE_TOKEN}x`, RELEASE_TOKEN)).toBe(false);
    expect(bearerMatches(RELEASE_TOKEN, RELEASE_TOKEN)).toBe(false);
    expect(bearerMatches(undefined, RELEASE_TOKEN)).toBe(false);
    expect(bearerMatches('Bearer ', '')).toBe(false);
  });

  it('missing or wrong token → 401; right token → release result (refs only)', async () => {
    const s = await start();
    try {
      expect((await post(s.url, undefined, null)).status).toBe(401);
      expect((await post(s.url, undefined, 'wrong-token-fixture-000000000000000000')).status).toBe(401);
      const ok = await post(s.url, '{"dry_run":true,"max_orders":5}');
      expect(ok.status).toBe(200);
      const body = (await ok.json()) as Record<string, unknown>;
      expect(body).toMatchObject({
        status: 'ok',
        dry_run: true,
        activated: [],
        remaining: [],
        balance_usd: '0.00',
      });
      const empty = await post(s.url);
      expect(empty.status).toBe(200);
      expect((await post(s.url, '{"dry_run":"yes"}')).status).toBe(400);
      expect((await post(s.url, '{"extra":1}')).status).toBe(400);
      expect((await post(s.url, 'x'.repeat(2048))).status).toBe(413);
      expect((await fetch(s.url, { headers: { authorization: `Bearer ${RELEASE_TOKEN}` } })).status).toBe(
        405,
      );
      expect(s.h.logLines.join('\n')).not.toContain(RELEASE_TOKEN);
    } finally {
      await s.close();
    }
  });

  it('unavailable RC balance → 503 without activating anything', async () => {
    const s = await start();
    try {
      if (s.h.rcClient) s.h.rcClient.unavailable = true;
      const r = await post(s.url, '{}');
      expect(r.status).toBe(503);
      expect(((await r.json()) as { status: string }).status).toBe('rc_unavailable');
    } finally {
      await s.close();
    }
  });

  it('disabled when the token is unset or OT_RC_ENABLED=false (404)', async () => {
    const noToken = await start({ release: null });
    try {
      expect((await post(noToken.url, '{}')).status).toBe(404);
    } finally {
      await noToken.close();
    }
    const noRc = await start({ rc: false });
    try {
      expect((await post(noRc.url, '{}')).status).toBe(404);
    } finally {
      await noRc.close();
    }
  });

  it('rate-limited per client IP (before authentication)', async () => {
    const s = await start({ release: { token: RELEASE_TOKEN, ratePerMinute: 2, trustProxy: false } });
    try {
      expect((await post(s.url, '{}', 'wrong-token-fixture-000000000000000000')).status).toBe(401);
      expect((await post(s.url, '{}')).status).toBe(200);
      expect((await post(s.url, '{}')).status).toBe(429);
    } finally {
      await s.close();
    }
  });
});
