import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/env.js';
import {
  type AnalyticsRelay,
  type AnalyticsRelayOptions,
  createAnalyticsRelay,
  LANDING_EVENT_NAMES,
} from '../../src/http/analytics-relay.js';
import { ANALYTICS_RELAY_ROUTE, createHttpServer } from '../../src/http/server.js';
import { AgentTokenAuthenticator } from '../../src/mcp/auth.js';
import { createHarness, type Harness } from '../helpers/harness.js';

const API_KEY = 'phc_REPLACE_ME_FIXTURE';
const HOST = 'https://eu.i.posthog.example.test';
const ORIGIN = 'https://oliveratech.com';
const WWW = 'https://www.oliveratech.com';
const DID = 'anon-k3j9x0q2m7p1';

interface Captured {
  url: string;
  init: RequestInit;
  body: Record<string, any>;
}

function fakeFetch(respond: (signal: AbortSignal) => Promise<Response> = async () => new Response(null)) {
  const calls: Captured[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init!, body: JSON.parse(String(init!.body)) });
    return respond(init!.signal!);
  }) as typeof fetch;
  return { calls, impl };
}

async function start(
  opts: { relay?: Partial<AnalyticsRelayOptions> | null; fetchImpl?: typeof fetch } = {},
): Promise<{ h: Harness; url: string; relay: AnalyticsRelay | null; close: () => Promise<void> }> {
  const h = await createHarness();
  const relay =
    opts.relay === null
      ? null
      : createAnalyticsRelay({
          apiKey: API_KEY,
          host: HOST,
          allowedOrigins: [ORIGIN, WWW],
          ratePerMinute: 1000,
          maxBodyBytes: 4096,
          trustProxy: false,
          logger: h.logger,
          clock: h.clock,
          fetchImpl: opts.fetchImpl,
          ...opts.relay,
        });
  const server = createHttpServer({
    services: h.services,
    executor: h.executor,
    authenticator: new AgentTokenAuthenticator(h.repos.agents),
    logger: h.logger,
    options: {
      mcpMaxBodyBytes: 64 * 1024,
      webhookMaxBodyBytes: 8 * 1024,
      webhookPath: '/webhooks/payments/kaia-pay',
      analyticsRelay: relay,
    },
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${ANALYTICS_RELAY_ROUTE}`;
  return {
    h,
    url,
    relay,
    close: async () => {
      await relay?.settled();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

const send = (url: string, body: unknown, headers: Record<string, string> = { origin: ORIGIN }) =>
  fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'text/plain;charset=UTF-8', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

const unhandled: unknown[] = [];
const onUnhandled = (e: unknown) => unhandled.push(e);
beforeEach(() => {
  unhandled.length = 0;
  process.on('unhandledRejection', onUnhandled);
});
afterEach(() => {
  process.off('unhandledRejection', onUnhandled);
  expect(unhandled).toEqual([]);
});

describe('analytics relay: happy path', () => {
  it('accepts every allowed event from both landing origins and forwards it server-side', async () => {
    const f = fakeFetch();
    const { h, url, relay, close } = await start({ fetchImpl: f.impl });
    try {
      for (const origin of [ORIGIN, WWW]) {
        for (const event of LANDING_EVENT_NAMES) {
          const res = await send(
            url,
            { event, distinct_id: DID, properties: { path: '/planes' } },
            { origin },
          );
          expect(res.status).toBe(204);
          expect(await res.text()).toBe('');
          expect(res.headers.get('access-control-allow-origin')).toBe(origin);
          expect(res.headers.get('vary')).toBe('Origin');
          expect(res.headers.get('cache-control')).toBe('no-store');
          expect(res.headers.get('access-control-allow-credentials')).toBeNull();
          expect(res.headers.get('set-cookie')).toBeNull();
          expect(JSON.stringify([...res.headers])).not.toContain(API_KEY);
        }
      }
      await relay!.settled();
      expect(f.calls).toHaveLength(LANDING_EVENT_NAMES.length * 2);
      const first = f.calls[0]!;
      expect(first.url).toBe(`${HOST}/i/v0/e/`);
      expect(first.init.method).toBe('POST');
      expect(first.init.headers).toEqual({ 'content-type': 'application/json' });
      expect(first.body).toEqual({
        api_key: API_KEY,
        event: 'page_view',
        distinct_id: DID,
        timestamp: h.clock.now().toISOString(),
        properties: {
          path: '/planes',
          $lib: 'oliveratech-landing-relay',
          $process_person_profile: false,
          $geoip_disable: true,
        },
      });
      expect(f.calls.map((c) => c.body.event)).toEqual([...LANDING_EVENT_NAMES, ...LANDING_EVENT_NAMES]);
      expect(
        h.logLines.some((l) => l.includes('analytics relay forwarded') && l.includes('"status":200')),
      ).toBe(true);
    } finally {
      await close();
    }
  });

  it('answers the CORS preflight with 204 and the right headers', async () => {
    const { url, close } = await start({ fetchImpl: fakeFetch().impl });
    try {
      const res = await fetch(url, {
        method: 'OPTIONS',
        headers: { origin: WWW, 'access-control-request-method': 'POST' },
      });
      expect(res.status).toBe(204);
      expect(res.headers.get('access-control-allow-origin')).toBe(WWW);
      expect(res.headers.get('access-control-allow-methods')).toBe('POST, OPTIONS');
      expect(res.headers.get('access-control-allow-headers')).toBe('content-type');
      expect(res.headers.get('access-control-max-age')).toBe('600');
      expect(res.headers.get('vary')).toBe('Origin');
      expect(res.headers.get('access-control-allow-credentials')).toBeNull();
      expect(res.headers.get('set-cookie')).toBeNull();
    } finally {
      await close();
    }
  });
});

describe('analytics relay: rejections forward nothing', () => {
  it('403 for a missing or disallowed Origin (no ACAO)', async () => {
    const f = fakeFetch();
    const { url, relay, close } = await start({ fetchImpl: f.impl });
    try {
      const ok = { event: 'page_view', distinct_id: DID };
      for (const origin of [
        'https://evil.example',
        'https://oliveratech.com.evil.example',
        'https://preview-1.oliveratech.pages.dev',
        'http://oliveratech.com',
        'null',
      ]) {
        const res = await send(url, ok, { origin });
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: 'forbidden' });
        expect(res.headers.get('access-control-allow-origin')).toBeNull();
        expect(res.headers.get('vary')).toBe('Origin');
      }
      const noOrigin = await send(url, ok, {});
      expect(noOrigin.status).toBe(403);
      const preflight = await fetch(url, { method: 'OPTIONS', headers: { origin: 'https://evil.example' } });
      expect(preflight.status).toBe(403);
      await relay!.settled();
      expect(f.calls).toEqual([]);
    } finally {
      await close();
    }
  });

  it('400 for unknown events, bad ids, invalid JSON and wrong shapes', async () => {
    const f = fakeFetch();
    const { url, relay, close } = await start({ fetchImpl: f.impl });
    try {
      const cases: Array<[unknown, string]> = [
        [{ event: 'purchase', distinct_id: DID }, 'invalid_event'],
        [{ event: '$pageview', distinct_id: DID }, 'invalid_event'],
        [{ distinct_id: DID }, 'invalid_event'],
        [{ event: 42, distinct_id: DID }, 'invalid_event'],
        [[{ event: 'page_view', distinct_id: DID }], 'invalid_event'],
        ['null', 'invalid_event'],
        ['"page_view"', 'invalid_event'],
        [{ event: 'page_view' }, 'invalid_distinct_id'],
        [{ event: 'page_view', distinct_id: 'anon-short' }, 'invalid_distinct_id'],
        [{ event: 'page_view', distinct_id: 'anon-UPPERCASE123' }, 'invalid_distinct_id'],
        [{ event: 'page_view', distinct_id: 'u_0123456789abcdef' }, 'invalid_distinct_id'],
        [{ event: 'page_view', distinct_id: `anon-${'a'.repeat(49)}` }, 'invalid_distinct_id'],
        [{ event: 'page_view', distinct_id: DID, properties: ['x'] }, 'invalid_properties'],
        [{ event: 'page_view', distinct_id: DID, properties: 'path=/' }, 'invalid_properties'],
        ['{not json', 'invalid_json'],
        ['', 'invalid_json'],
      ];
      for (const [body, error] of cases) {
        const res = await send(url, body);
        expect({ body, status: res.status }).toEqual({ body, status: 400 });
        expect(await res.json()).toEqual({ error });
        expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN);
      }
      await relay!.settled();
      expect(f.calls).toEqual([]);
    } finally {
      await close();
    }
  });

  it('413 over the body cap, 405 for GET', async () => {
    const f = fakeFetch();
    const { url, relay, close } = await start({ fetchImpl: f.impl, relay: { maxBodyBytes: 256 } });
    try {
      const big = await send(url, {
        event: 'page_view',
        distinct_id: DID,
        properties: { path: 'x'.repeat(300) },
      });
      expect(big.status).toBe(413);
      const get = await fetch(url, { headers: { origin: ORIGIN } });
      expect(get.status).toBe(405);
      expect(get.headers.get('allow')).toBe('POST, OPTIONS');
      await relay!.settled();
      expect(f.calls).toEqual([]);
    } finally {
      await close();
    }
  });

  it('429 after the per-IP limit', async () => {
    const f = fakeFetch();
    const { url, relay, close } = await start({ fetchImpl: f.impl, relay: { ratePerMinute: 2 } });
    try {
      const codes = [];
      for (let i = 0; i < 3; i++)
        codes.push((await send(url, { event: 'page_view', distinct_id: DID })).status);
      expect(codes).toEqual([204, 204, 429]);
      await relay!.settled();
      expect(f.calls).toHaveLength(2);
    } finally {
      await close();
    }
  });

  it('with trustProxy the last X-Forwarded-For entry is the limiter key', async () => {
    const f = fakeFetch();
    const { url, close } = await start({ fetchImpl: f.impl, relay: { ratePerMinute: 2, trustProxy: true } });
    try {
      const ev = { event: 'page_view', distinct_id: DID };
      const codes = [];
      for (let i = 0; i < 3; i++)
        codes.push(
          (await send(url, ev, { origin: ORIGIN, 'x-forwarded-for': `10.0.0.${i}, 192.0.2.7` })).status,
        );
      expect(codes).toEqual([204, 204, 429]);
      expect((await send(url, ev, { origin: ORIGIN, 'x-forwarded-for': '192.0.2.8' })).status).toBe(204);
    } finally {
      await close();
    }
  });

  it('route does not exist when the relay is disabled', async () => {
    const { url, close } = await start({ relay: null });
    try {
      expect((await send(url, { event: 'page_view', distinct_id: DID })).status).toBe(404);
      expect((await fetch(url, { method: 'OPTIONS', headers: { origin: ORIGIN } })).status).toBe(404);
    } finally {
      await close();
    }
  });
});

describe('analytics relay: privacy of the forwarded payload', () => {
  it('drops unknown keys, PII-looking and over-long values; ignores client timestamp and headers', async () => {
    const f = fakeFetch();
    const { h, url, relay, close } = await start({ fetchImpl: f.impl, relay: { trustProxy: true } });
    try {
      const res = await send(
        url,
        {
          event: 'cta_whatsapp_clicked',
          distinct_id: DID,
          timestamp: '2001-01-01T00:00:00.000Z',
          $ip: '203.0.113.9',
          properties: {
            path: '/',
            lang: 'es',
            cta_location: 'hero',
            utm_source: 'newsletter',
            email: 'buyer@example.test',
            $ip: '203.0.113.9',
            $set: { name: 'x' },
            utm_campaign: 'buyer@example.test',
            utm_content: '+591 70000000',
            navigates_to: 'https://wa.me/59170000000',
            referrer_host: 'r'.repeat(101),
            page_type: 42,
            utm_term: null,
          },
        },
        {
          origin: ORIGIN,
          'x-forwarded-for': '203.0.113.9',
          'user-agent': 'FixtureBrowser/1.0',
          referer: 'https://oliveratech.com/planes?ref=fixture',
          cookie: 'ot_sid=fixture-cookie',
        },
      );
      expect(res.status).toBe(204);
      await relay!.settled();
      expect(f.calls).toHaveLength(1);
      const call = f.calls[0]!;
      expect(call.body.timestamp).toBe(h.clock.now().toISOString());
      expect(call.body.properties).toEqual({
        path: '/',
        lang: 'es',
        cta_location: 'hero',
        utm_source: 'newsletter',
        $lib: 'oliveratech-landing-relay',
        $process_person_profile: false,
        $geoip_disable: true,
      });
      expect(Object.keys(call.body).sort()).toEqual([
        'api_key',
        'distinct_id',
        'event',
        'properties',
        'timestamp',
      ]);
      expect(call.init.headers).toEqual({ 'content-type': 'application/json' });
      expect(call.init.credentials).toBeUndefined();
      const wire = JSON.stringify(call);
      for (const leaked of ['203.0.113.9', 'FixtureBrowser', 'ref=fixture', 'fixture-cookie', 'buyer@'])
        expect(wire).not.toContain(leaked);
    } finally {
      await close();
    }
  });

  it('considers at most 16 property keys', async () => {
    const f = fakeFetch();
    const { url, relay, close } = await start({ fetchImpl: f.impl });
    try {
      const properties: Record<string, string> = {};
      for (let i = 0; i < 16; i++) properties[`junk_${i}`] = 'x';
      properties.path = '/late';
      expect((await send(url, { event: 'page_view', distinct_id: DID, properties })).status).toBe(204);
      await relay!.settled();
      expect(f.calls[0]!.body.properties.path).toBeUndefined();
    } finally {
      await close();
    }
  });
});

describe('analytics relay: fails silently', () => {
  const cases: Array<[string, (signal: AbortSignal) => Promise<Response>, string]> = [
    ['rejecting fetch', () => Promise.reject(new TypeError(`fetch failed ${HOST}/i/v0/e/`)), 'network'],
    ['HTTP 500', async () => new Response('upstream down', { status: 500 }), 'http_5xx'],
    ['HTTP 401', async () => new Response('bad key', { status: 401 }), 'http_4xx'],
    [
      'hanging fetch',
      (signal) =>
        new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
      'timeout',
    ],
  ];
  for (const [label, respond, reason] of cases) {
    it(`${label} still yields 204 and logs only {event, reason}`, async () => {
      const f = fakeFetch(respond);
      const { h, url, relay, close } = await start({
        fetchImpl: f.impl,
        relay: { timeoutMs: 50, trustProxy: true },
      });
      try {
        const res = await send(
          url,
          { event: 'quote_started', distinct_id: DID },
          { origin: ORIGIN, 'x-forwarded-for': '198.51.100.23' },
        );
        expect(res.status).toBe(204);
        await relay!.settled();
        expect(f.calls).toHaveLength(1);
        const warn = h.logLines
          .map((l) => JSON.parse(l))
          .find((r) => r.msg === 'analytics relay forward failed');
        expect(warn).toMatchObject({ level: 'warn', event: 'quote_started', reason });
        const logs = h.logLines.join('\n');
        for (const leaked of [API_KEY, '198.51.100.23', '127.0.0.1', DID, HOST, 'upstream down'])
          expect(logs).not.toContain(leaked);
      } finally {
        await close();
      }
    });
  }
});

describe('analytics relay configuration', () => {
  it('has safe defaults', () => {
    const c = loadConfig({});
    expect(c.ANALYTICS_RELAY_ENABLED).toBe(true);
    expect(c.ANALYTICS_RELAY_ORIGINS).toEqual(['https://oliveratech.com', 'https://www.oliveratech.com']);
    expect(c.ANALYTICS_RELAY_RATE_PER_MINUTE).toBe(120);
    expect(c.ANALYTICS_RELAY_MAX_BODY_BYTES).toBe(4096);
  });

  it('can be switched off and tuned', () => {
    const c = loadConfig({
      ANALYTICS_RELAY_ENABLED: 'false',
      ANALYTICS_RELAY_ORIGINS: 'https://oliveratech.com, https://staging.oliveratech.com',
      ANALYTICS_RELAY_RATE_PER_MINUTE: '10',
      ANALYTICS_RELAY_MAX_BODY_BYTES: '1024',
    });
    expect(c.ANALYTICS_RELAY_ENABLED).toBe(false);
    expect(c.ANALYTICS_RELAY_ORIGINS).toEqual(['https://oliveratech.com', 'https://staging.oliveratech.com']);
    expect(c.ANALYTICS_RELAY_RATE_PER_MINUTE).toBe(10);
    expect(c.ANALYTICS_RELAY_MAX_BODY_BYTES).toBe(1024);
  });

  it('rejects non-https or non-bare origins and out-of-range limits', () => {
    for (const origins of [
      'http://oliveratech.com',
      'https://oliveratech.com/',
      'https://oliveratech.com/x',
      '*',
    ])
      expect(() => loadConfig({ ANALYTICS_RELAY_ORIGINS: origins })).toThrow(/ANALYTICS_RELAY_ORIGINS/);
    expect(() => loadConfig({ ANALYTICS_RELAY_RATE_PER_MINUTE: '0' })).toThrow(
      /ANALYTICS_RELAY_RATE_PER_MINUTE/,
    );
    expect(() => loadConfig({ ANALYTICS_RELAY_MAX_BODY_BYTES: '100' })).toThrow(
      /ANALYTICS_RELAY_MAX_BODY_BYTES/,
    );
    expect(() => loadConfig({ ANALYTICS_RELAY_MAX_BODY_BYTES: '70000' })).toThrow(
      /ANALYTICS_RELAY_MAX_BODY_BYTES/,
    );
  });
});
