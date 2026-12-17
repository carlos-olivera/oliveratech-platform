import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getGlobalDispatcher, ProxyAgent } from 'undici';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HttpFinanceWebhookSender } from '../../src/adapters/reseller-provider/finance-webhook.js';
import {
  HttpResellerProviderClient,
  RC_PROXY_NOT_CONFIGURED,
} from '../../src/adapters/reseller-provider/http-client.js';
import { buildApp, buildRcSettings } from '../../src/app.js';
import { loadConfig } from '../../src/config/env.js';
import { createLogger, redact, redactString } from '../../src/observability/logger.js';
import { RcUnavailableError } from '../../src/ports/reseller-provider.js';
import {
  confirmContact,
  createHarness,
  payQuote,
  TEST_RC_POLICY_ENV,
  verifyLeadContact,
  settleDiscountStep,
} from '../helpers/harness.js';

/** Fixture credentials — not real secrets of any system. */
const RC_KEY = 'rc-api-key-fixture-not-real-000';
const PROXY_USER = 'rcproxyuser';
const PROXY_PASS = 'proxy-pass-fixture-S3CRET';

function recordingLogger() {
  const lines: string[] = [];
  return { lines, logger: createLogger({ level: 'debug', sink: (l) => lines.push(l) }) };
}

const listen = (s: Server) =>
  new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));
const close = (s: Server) => new Promise<void>((r) => s.close(() => r()));

/**
 * Local stand-ins: a "reseller provider" origin answering the balance endpoint, and a forward proxy (CONNECT
 * tunnel or absolute-form request) that records what it was asked to carry and the Proxy-Authorization it
 * got.
 */
let rcPort = 0;
let proxyPort = 0;
const rcHits: string[] = [];
const proxied: Array<{ kind: 'connect' | 'forward'; target: string; auth: string | undefined }> = [];
const rcServer = createServer((req, res) => {
  rcHits.push(req.url ?? '');
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify({
      sellingcurrencysymbol: 'BOB',
      sellingcurrencybalance: 42.0,
      sellingcurrencylockedbalance: 0.0,
    }),
  );
});
const proxyServer = createServer((req, res) => {
  // Absolute-form request (plain-HTTP proxying).
  proxied.push({ kind: 'forward', target: req.url ?? '', auth: req.headers['proxy-authorization'] });
  const u = new URL(req.url ?? '');
  const up = httpRequest(
    { host: '127.0.0.1', port: Number(u.port), path: `${u.pathname}${u.search}`, method: req.method },
    (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    },
  );
  req.pipe(up);
});
proxyServer.on('connect', (req, socket, head) => {
  proxied.push({ kind: 'connect', target: req.url ?? '', auth: req.headers['proxy-authorization'] });
  const [, port] = (req.url ?? '').split(':');
  const up = connect(Number(port), '127.0.0.1', () => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    up.write(head);
    up.pipe(socket);
    socket.pipe(up);
  });
  up.on('error', () => socket.destroy());
  socket.on('error', () => up.destroy());
});

beforeAll(async () => {
  rcPort = await listen(rcServer);
  proxyPort = await listen(proxyServer);
});
afterAll(async () => {
  rcServer.closeAllConnections();
  proxyServer.closeAllConnections();
  await close(rcServer);
  await close(proxyServer);
});

const proxyUrl = () => `http://${PROXY_USER}:${PROXY_PASS}@127.0.0.1:${proxyPort}`;
const client = (o: Partial<ConstructorParameters<typeof HttpResellerProviderClient>[0]> = {}) =>
  new HttpResellerProviderClient({
    baseUrl: `http://127.0.0.1:${rcPort}`,
    authUserId: '123456',
    apiKey: RC_KEY,
    region: 'gbl',
    logger: recordingLogger().logger,
    ...o,
  });

describe('Reseller provider forward proxy (OT_RC_PROXY_URL)', () => {
  it('routes the reseller provider adapter through the proxy with Basic proxy credentials', async () => {
    proxied.length = 0;
    rcHits.length = 0;
    const { lines, logger } = recordingLogger();
    const c = client({ proxyUrl: proxyUrl(), requireProxy: true, logger });
    expect(c.usesProxy).toBe(true);
    expect(await c.getBalance()).toEqual({ availableMinor: 4200, currency: 'BOB' });
    expect(proxied).toHaveLength(1);
    expect(proxied[0]?.target).toContain(`127.0.0.1:${rcPort}`);
    expect(proxied[0]?.auth).toBe(`Basic ${Buffer.from(`${PROXY_USER}:${PROXY_PASS}`).toString('base64')}`);
    expect(rcHits).toHaveLength(1);
    expect(lines.join('\n')).not.toMatch(new RegExp(`${PROXY_PASS}|${PROXY_USER}|${RC_KEY}`));
  });

  it('no other outbound call goes through the proxy: no global dispatcher, no proxy env', async () => {
    proxied.length = 0;
    const before = getGlobalDispatcher();
    const envBefore = { http: process.env.HTTP_PROXY, https: process.env.HTTPS_PROXY };
    const c = client({ proxyUrl: proxyUrl() });
    await c.getBalance();
    expect(proxied).toHaveLength(1);
    // The runtime fetch (used by every other adapter) still goes direct.
    const direct = await fetch(`http://127.0.0.1:${rcPort}/direct-check`);
    expect(direct.status).toBe(200);
    expect(proxied).toHaveLength(1);
    expect(getGlobalDispatcher()).toBe(before);
    expect(getGlobalDispatcher()).not.toBeInstanceOf(ProxyAgent);
    expect({ http: process.env.HTTP_PROXY, https: process.env.HTTPS_PROXY }).toEqual(envBefore);

    // Building the whole app with a proxy configured changes nothing global either.
    const app = await buildApp(
      loadConfig({
        OT_RC_ENABLED: 'true',
        OT_RC_AUTH_USERID: '123456',
        OT_RC_API_KEY: RC_KEY,
        OT_RC_PROXY_URL: proxyUrl(),
        DNS_RESOLVER: 'offline',
      }),
      { logger: recordingLogger().logger },
    );
    expect(getGlobalDispatcher()).toBe(before);
    expect(process.env.HTTPS_PROXY).toBe(envBefore.https);
    await app.close();

    // Other senders never receive a dispatcher.
    const inits: RequestInit[] = [];
    const spy = (async (_u: string | URL, init?: RequestInit) => {
      inits.push(init ?? {});
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    await new HttpFinanceWebhookSender({
      url: 'https://finance-agent.example.bo/hooks/ot',
      secret: 'finance-webhook-secret-fixture-not-real-0000',
      logger: recordingLogger().logger,
      fetchImpl: spy,
    }).send('rc.balance.low', {
      event: 'rc.balance.low',
      delivery_id: 'a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d',
      currency: 'BOB',
      occurred_at: new Date().toISOString(),
      order: null,
      balance: {
        rc_balance: null,
        reserved: '0.00',
        available: null,
        shortfall: null,
        low_threshold: '48.00',
      },
      billing_name: null,
    });
    expect(inits[0]).not.toHaveProperty('dispatcher');
  });

  it('only the reseller provider adapter references undici / a dispatcher; nobody sets a global dispatcher', () => {
    const root = fileURLToPath(new URL('../../src/', import.meta.url));
    const walk = (d: string): string[] =>
      readdirSync(d).flatMap((n) => {
        const p = join(d, n);
        return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
      });
    const users = walk(root)
      .filter((f) => /from 'undici'|ProxyAgent|dispatcher/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(root, f));
    expect(users).toEqual([join('adapters', 'reseller-provider', 'http-client.ts')]);
    for (const f of walk(root))
      expect(readFileSync(f, 'utf8')).not.toMatch(/setGlobalDispatcher|HTTPS?_PROXY/);
  });

  it('the injected fetch gets the per-client ProxyAgent (same instance every call); none without a proxy', async () => {
    const inits: Array<RequestInit & { dispatcher?: unknown }> = [];
    const spy = (async (_u: string | URL, init?: RequestInit) => {
      inits.push((init ?? {}) as RequestInit & { dispatcher?: unknown });
      return new Response(
        JSON.stringify({
          sellingcurrencysymbol: 'BOB',
          sellingcurrencybalance: '1.00',
          sellingcurrencylockedbalance: 0,
          entityid: '9',
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    const c = client({ proxyUrl: proxyUrl(), fetchImpl: spy });
    await c.getBalance();
    await c.addWorkspaceOrder({
      orderId: 'ord_fx',
      domain: 'example.bo',
      seats: 1,
      months: 1,
      planId: 'p',
      customerId: '1',
    });
    expect(inits[0]?.dispatcher).toBeInstanceOf(ProxyAgent);
    expect(inits[1]?.dispatcher).toBe(inits[0]?.dispatcher);
    // Non-production direct path (no proxy): plain request, no dispatcher.
    const direct = client({ fetchImpl: spy });
    expect(await direct.getBalance()).toEqual({ availableMinor: 100, currency: 'BOB' });
    expect(inits[2]).not.toHaveProperty('dispatcher');
  });

  it('production without a proxy: fails closed with rc_proxy_not_configured and never calls fetch', async () => {
    let calls = 0;
    const spy = (async () => {
      calls++;
      return new Response('{}');
    }) as typeof fetch;
    const c = client({ requireProxy: true, fetchImpl: spy });
    expect(c.proxyMissing).toBe(true);
    await expect(c.getBalance()).rejects.toMatchObject({ reason: RC_PROXY_NOT_CONFIGURED });
    expect(
      await c.addWorkspaceOrder({
        orderId: 'o',
        domain: 'example.bo',
        seats: 1,
        months: 1,
        planId: 'p',
        customerId: '1',
      }),
    ).toEqual({ ok: false, reason: RC_PROXY_NOT_CONFIGURED });
    expect(calls).toBe(0);
  });

  it('proxy failures are sanitized: no proxy credentials in errors or logs', async () => {
    const { lines, logger } = recordingLogger();
    const deadUrl = `http://${PROXY_USER}:${PROXY_PASS}@127.0.0.1:1`;
    const c = client({ proxyUrl: deadUrl, logger, timeoutMs: 2000 });
    let err: unknown;
    try {
      await c.getBalance();
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(RcUnavailableError);
    expect((err as Error).message).toBe('Reseller provider unavailable: network');
    const all = lines.join('\n');
    expect(all).toContain('reseller provider request failed');
    expect(all).not.toContain(PROXY_PASS);
    expect(all).not.toContain(PROXY_USER);
  });

  it('config: OT_RC_PROXY_URL validated without echo; redacted by key and URL pattern; boot log has no URL', () => {
    let msg = '';
    try {
      loadConfig({ OT_RC_PROXY_URL: `ftp://${PROXY_USER}:${PROXY_PASS}@proxy.example:21` });
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain('OT_RC_PROXY_URL');
    expect(msg).not.toContain(PROXY_PASS);
    expect(() => loadConfig({ OT_RC_PROXY_URL: 'not a url' })).toThrow(/OT_RC_PROXY_URL/);
    expect(loadConfig({ OT_RC_PROXY_URL: proxyUrl() }).OT_RC_PROXY_URL).toBe(proxyUrl());
    expect(loadConfig({ OT_RC_PROXY_URL: '' }).OT_RC_PROXY_URL).toBeUndefined();
    expect(redact({ proxyUrl: proxyUrl() })).toEqual({ proxyUrl: '[REDACTED]' });
    expect(redactString(`via ${proxyUrl()}`)).not.toContain(PROXY_PASS);

    const prod = {
      NODE_ENV: 'production',
      STORAGE: 'postgres',
      DATABASE_URL: 'postgres://u:p@db/x',
      PAYMENT_PROVIDER: 'kaia-pay',
      KAIA_PAY_BASE_URL: 'https://sandbox.pay.kaialatam.com',
      KAIA_PAY_API_KEY: 'pbk_test_REPLACE_ME_FIXTURE',
      KAIA_PAY_WEBHOOK_SECRET: 'whsec_REPLACE_ME_FIXTURE',
      PRICE_SOURCE: 'db',
      ...TEST_RC_POLICY_ENV,
      OT_RC_ENABLED: 'true',
      OT_RC_AUTH_USERID: '123456',
      OT_RC_API_KEY: RC_KEY,
      OT_RC_CUSTOMER_ID: '1000001',
      OT_RC_PLAN_MAP_JSON: '{"ws-starter":"plan-fx-1"}',
    };
    // Production boots without the proxy (the rest of the platform keeps running) …
    const { lines, logger } = recordingLogger();
    const s = buildRcSettings(loadConfig(prod), logger, () => new Date());
    expect((s.client as HttpResellerProviderClient).proxyMissing).toBe(true);
    expect(lines.join('\n')).toContain('rc_proxy_not_configured');
    // … and with it, the client uses the proxy; the URL is never logged.
    const withProxy = recordingLogger();
    const s2 = buildRcSettings(
      loadConfig({ ...prod, OT_RC_PROXY_URL: proxyUrl() }),
      withProxy.logger,
      () => new Date(),
    );
    expect((s2.client as HttpResellerProviderClient).usesProxy).toBe(true);
    expect(withProxy.lines.join('\n')).not.toMatch(new RegExp(`${PROXY_PASS}|${PROXY_USER}`));
  });
});

describe('Reseller provider gate with the proxy missing in production (fail closed + alert)', () => {
  it('quotes go pending_balance, paid orders wait, no reseller provider request; one alert (e-mail, webhook, board task) per window', async () => {
    let calls = 0;
    const spy = (async () => {
      calls++;
      return new Response('{}');
    }) as typeof fetch;
    const { lines, logger } = recordingLogger();
    const port = new HttpResellerProviderClient({
      baseUrl: 'https://httpapi.com',
      authUserId: '123456',
      apiKey: RC_KEY,
      region: 'gbl',
      requireProxy: true,
      logger,
      fetchImpl: spy,
    });
    const h = await createHarness({ rc: { port } });
    const lead = await h.call('sales', 'upsert_lead', { channel: 'email', handle: 'cliente@example.com' });
    const quote = async () => {
      await verifyLeadContact(h, lead.data.lead_id, 'sales');
      const q = await h.call('sales', 'create_quote', {
        lead_id: lead.data.lead_id,
        product_type: 'workspace',
        sku: 'ws-starter',
        quantity: 2,
        term_months: 12,
        facts: { domain: 'example-customer.test' },
      });
      await h.call('sales', 'accept_quote_terms', {
        order_id: q.data.order_id,
        quote_id: q.data.quote.quote_id,
        accepted_policies: q.data.quote.policies_to_disclose,
      });
      await confirmContact(h, q.data.order_id);
      return q;
    };
    const q = await quote();
    expect(q.data.fulfillment_mode).toBe('pending_balance');
    await h.call('sales', 'accept_activation_notice', {
      order_id: q.data.order_id,
      quote_id: q.data.quote.quote_id,
      accepted: true,
    });
    await settleDiscountStep(h, q.data.quote.quote_id);
    expect((await h.call('sales', 'issue_charge', { quote_id: q.data.quote.quote_id })).ok).toBe(true);
    await payQuote(h, q.data.quote.quote_id);
    await quote();
    await h.services.rc?.flush();

    expect((await h.repos.orders.get(q.data.order_id))?.state).toBe('awaiting_balance');
    expect(calls).toBe(0);
    expect(h.email.sent.filter((m) => m.tag === 'rc_proxy_missing')).toHaveLength(1);
    const hooks = (h.financeWebhook?.sent ?? []).filter((d) => d.event === 'rc.proxy.missing');
    expect(hooks).toHaveLength(1);
    expect(hooks[0]?.payload.order).toBeNull();
    const tasks = (await h.repos.boardTasks.listOpen()).filter((t) => t.reason === RC_PROXY_NOT_CONFIGURED);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.kind).toBe('escalation');

    // The release run fails closed too (balance unreadable → 503-style result, nothing activated).
    const r = await h.services.rcRelease!.releasePending();
    expect(r.status).toBe('rc_unavailable');
    expect(calls).toBe(0);

    // Next window: alerted again.
    h.clock.advanceHours(12);
    await quote();
    await h.services.rc?.flush();
    expect(h.email.sent.filter((m) => m.tag === 'rc_proxy_missing')).toHaveLength(2);
    expect([...h.logLines, ...lines].join('\n')).not.toContain(RC_KEY);
  });
});
