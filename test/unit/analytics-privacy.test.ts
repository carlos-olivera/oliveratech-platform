import { afterEach, describe, expect, it, vi } from 'vitest';
import { NoopAnalyticsSink, PostHogAnalyticsSink } from '../../src/adapters/analytics/index.js';
import { buildApp } from '../../src/app.js';
import { AnalyticsEmitter, normalizeQuestion, pseudonymousId } from '../../src/application/analytics.js';
import { analyticsMode, loadConfig } from '../../src/config/env.js';
import { ManualClock } from '../../src/domain/clock.js';
import { looksPersonal, sanitizeAnalyticsEvent } from '../../src/domain/analytics.js';
import { createLogger, silentLogger } from '../../src/observability/logger.js';
import type { AnalyticsEvent } from '../../src/ports/analytics.js';
import {
  createHarness,
  kaiaWebhook,
  paidData,
  quoteAndCharge,
  TEST_PSEUDONYM_KEY,
} from '../helpers/harness.js';

/** Fixture values only (reserved/fictitious). */
const PHONE = '+59170000001';
const EMAIL = 'ana.perez@example-customer.test';
const NAME = 'Ana Pérez Fixture';
const NIT = '1234567019';
const FIXTURE_KEY = 'phc_FixtureProjectKeyNotReal000';
const HOST = 'https://eu.i.posthog.com';

const validQuote = {
  product_type: 'workspace',
  sku: 'ws-starter',
  operation: 'new' as const,
  quantity: 2,
  amount_minor: 1593,
  currency: 'BOB',
  channel: 'whatsapp' as const,
  held: false,
};

function mockFetch(status = 200) {
  const bodies: string[] = [];
  const fn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(String(init?.body));
    return new Response('{}', { status });
  });
  return { fn, bodies };
}

const ev = (i = 0): AnalyticsEvent => ({
  event: 'lead_created',
  distinctId: `u_${String(i).padStart(24, '0')}`,
  properties: { channel: 'web_chat' },
  timestamp: new Date('2026-03-10T12:00:00Z'),
});

describe('allow-list sanitizer', () => {
  it('accepts exactly the schema and rejects unknown keys, unknown events and wrong types', () => {
    expect(sanitizeAnalyticsEvent('quote_created', validQuote)).toEqual({ ok: true, properties: validQuote });
    expect(sanitizeAnalyticsEvent('quote_created', { ...validQuote, display_name: NAME })).toEqual({
      ok: false,
      reason: 'schema',
    });
    expect(sanitizeAnalyticsEvent('quote_created', { ...validQuote, lead_id: 'lead_000001' }).ok).toBe(false);
    expect(sanitizeAnalyticsEvent('page_viewed', {})).toEqual({ ok: false, reason: 'unknown_event' });
    expect(sanitizeAnalyticsEvent('payment_confirmed', { amount_minor: '1593' }).ok).toBe(false);
  });

  it('rejects phone, e-mail, NIT-like and URL values even inside allowed string fields', () => {
    expect(sanitizeAnalyticsEvent('quote_created', { ...validQuote, sku: EMAIL }).ok).toBe(false);
    expect(sanitizeAnalyticsEvent('quote_created', { ...validQuote, product_type: NIT })).toEqual({
      ok: false,
      reason: 'pii',
    });
    expect(sanitizeAnalyticsEvent('terms_accepted', { product_type: '700-000-01' })).toEqual({
      ok: false,
      reason: 'pii',
    });
    for (const s of [EMAIL, PHONE, '+591 700 00 001', NIT, 'https://user:pw@host.test/x', 'http://x.test']) {
      expect(looksPersonal(s)).toBe(true);
    }
    for (const s of ['workspace', 'ws-starter', 'BOB', 'kaia-pay', 'es-BO'])
      expect(looksPersonal(s)).toBe(false);
  });

  it('pseudonymous ids are stable per key, unlinkable across keys and never the lead id', () => {
    const a = pseudonymousId(TEST_PSEUDONYM_KEY, 'lead_000001');
    expect(a).toMatch(/^u_[0-9a-f]{24}$/);
    expect(pseudonymousId(TEST_PSEUDONYM_KEY, 'lead_000001')).toBe(a);
    expect(pseudonymousId(TEST_PSEUDONYM_KEY, 'lead_000002')).not.toBe(a);
    expect(pseudonymousId(`${TEST_PSEUDONYM_KEY}-rotated`, 'lead_000001')).not.toBe(a);
    expect(a).not.toContain('lead');
  });

  it('the emitter drops rejected events (counts only), never throws, and is off without a pseudonym key', () => {
    const captured: AnalyticsEvent[] = [];
    const sink = {
      enabled: true,
      capture: (e: AnalyticsEvent) => captured.push(e),
      flush: async () => {},
      shutdown: async () => {},
    };
    const clock = new ManualClock();
    const em = new AnalyticsEmitter(sink, TEST_PSEUDONYM_KEY, clock, silentLogger);
    em.emit('quote_created', 'lead_000001', { ...validQuote, sku: EMAIL });
    em.emit('quote_created', 'lead_000001', validQuote);
    expect(captured).toHaveLength(1);
    expect(em.dropped.schema).toBe(1);
    const throwing = new AnalyticsEmitter(
      {
        ...sink,
        capture: () => {
          throw new Error('boom');
        },
      },
      TEST_PSEUDONYM_KEY,
      clock,
      silentLogger,
    );
    expect(() => throwing.emit('lead_created', 'lead_1', { channel: 'web_chat' })).not.toThrow();
    expect(throwing.dropped.sink_error).toBe(1);
    expect(new AnalyticsEmitter(sink, null, clock, silentLogger).enabled).toBe(false);
    expect(
      new AnalyticsEmitter(new NoopAnalyticsSink(), TEST_PSEUDONYM_KEY, clock, silentLogger).enabled,
    ).toBe(false);
  });
});

describe('question normalization (KB-gap list)', () => {
  it('strips e-mails, phones, NIT-like numbers and URLs; keeps the meaningful words', () => {
    const n = normalizeQuestion(
      `¿Tienen soporte para astronautas?  escríbanme a ${EMAIL} o al ${PHONE}, NIT ${NIT}, ver https://user:pw@evil.test/x y www.mi-sitio.test`,
    );
    expect(n.question).toContain('astronautas');
    for (const leak of [EMAIL, '70000001', NIT, 'evil.test', 'user:pw', 'mi-sitio'])
      expect(n.question).not.toContain(leak);
    expect(n.redacted).toBe(true);
    expect(n.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('stores only [redacted] when (almost) nothing but personal data remains; same text → same hash', () => {
    expect(normalizeQuestion(`${EMAIL} ${PHONE}`).question).toBe('[redacted]');
    expect(normalizeQuestion(NIT).question).toBe('[redacted]');
    expect(normalizeQuestion('¿Hay   garantía?').hash).toBe(normalizeQuestion('¿hay garantía?').hash);
    expect(normalizeQuestion('x'.repeat(400)).question.length).toBeLessThanOrEqual(300);
  });
});

describe('PostHog sink (mocked fetch)', () => {
  const sinks: PostHogAnalyticsSink[] = [];
  const mk = (o: Partial<ConstructorParameters<typeof PostHogAnalyticsSink>[0]> = {}) => {
    const s = new PostHogAnalyticsSink({
      apiKey: FIXTURE_KEY,
      host: `${HOST}/`,
      logger: silentLogger,
      sleep: async () => undefined,
      ...o,
    });
    sinks.push(s);
    return s;
  };
  afterEach(async () => {
    for (const s of sinks.splice(0)) await s.shutdown();
  });

  it('posts batches to /batch/ with no-person-profile and no-GeoIP flags on every event', async () => {
    const f = mockFetch();
    const s = mk({ fetchImpl: f.fn });
    s.capture(ev(1));
    s.capture(ev(2));
    await s.flush();
    expect(f.fn).toHaveBeenCalledTimes(1);
    expect(f.fn.mock.calls[0]?.[0]).toBe(`${HOST}/batch/`);
    const body = JSON.parse(f.bodies[0] ?? '{}');
    expect(body.api_key).toBe(FIXTURE_KEY);
    expect(body.batch).toHaveLength(2);
    expect(body.batch[0]).toEqual({
      event: 'lead_created',
      distinct_id: ev(1).distinctId,
      properties: {
        channel: 'web_chat',
        $lib: 'oliveratech-platform',
        $process_person_profile: false,
        $geoip_disable: true,
      },
      timestamp: '2026-03-10T12:00:00.000Z',
    });
  });

  it('flushes automatically every 50 events, in batches of at most 50', async () => {
    const f = mockFetch();
    const s = mk({ fetchImpl: f.fn });
    for (let i = 0; i < 120; i++) s.capture(ev(i));
    expect(f.fn).toHaveBeenCalled(); // first batch left without waiting for the timer
    await s.flush();
    const sizes = f.bodies.map((b) => JSON.parse(b).batch.length);
    expect(sizes).toEqual([50, 50, 20]);
    expect(s.stats.sent).toBe(120);
  });

  it('retries 5xx/network errors with backoff, then drops; never throws', async () => {
    const f = mockFetch(503);
    const sleeps: number[] = [];
    const s = mk({
      fetchImpl: f.fn,
      maxRetries: 2,
      backoffMs: 10,
      sleep: async (ms) => void sleeps.push(ms),
    });
    s.capture(ev());
    await expect(s.flush()).resolves.toBeUndefined();
    expect(f.fn).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([10, 20]);
    expect(s.stats).toMatchObject({ sent: 0, dropped: 1, failedBatches: 1 });

    const boom = vi.fn(async () => {
      throw new Error('network down');
    });
    const s2 = mk({ fetchImpl: boom, maxRetries: 1 });
    s2.capture(ev());
    await expect(s2.flush()).resolves.toBeUndefined();
    expect(boom).toHaveBeenCalledTimes(2);
  });

  it('does not retry client errors (4xx other than 429)', async () => {
    const f = mockFetch(400);
    const s = mk({ fetchImpl: f.fn });
    s.capture(ev());
    await s.flush();
    expect(f.fn).toHaveBeenCalledTimes(1);
    expect(s.stats.dropped).toBe(1);
  });

  it('bounds the queue by dropping the oldest events; shutdown flushes what is left', async () => {
    const f = mockFetch();
    const s = mk({ fetchImpl: f.fn, maxQueue: 5, batchSize: 100 });
    for (let i = 0; i < 8; i++) s.capture(ev(i));
    expect(s.stats.dropped).toBe(3);
    await s.shutdown();
    const ids = JSON.parse(f.bodies[0] ?? '{}').batch.map((e: { distinct_id: string }) => e.distinct_id);
    expect(ids).toEqual([3, 4, 5, 6, 7].map((i) => ev(i).distinctId));
  });
});

describe('analytics configuration matrix', () => {
  afterEach(() => vi.unstubAllGlobals());
  const base = { DNS_RESOLVER: 'offline' };

  it('is disabled by default and treats empty variables as unset', () => {
    expect(analyticsMode(loadConfig(base))).toBe('disabled');
    expect(analyticsMode(loadConfig({ ...base, POSTHOG_API_KEY: '', POSTHOG_HOST: '' }))).toBe('disabled');
  });

  it('fails fast when only one of key/host is set, on non-https hosts and malformed keys (no values echoed)', () => {
    const msg = (env: Record<string, string>) => {
      try {
        loadConfig({ ...base, ...env });
        return '';
      } catch (e) {
        return (e as Error).message;
      }
    };
    expect(msg({ POSTHOG_API_KEY: FIXTURE_KEY })).toMatch(/POSTHOG_HOST.*set together/);
    expect(msg({ POSTHOG_HOST: HOST })).toMatch(/POSTHOG_API_KEY.*set together/);
    expect(msg({ POSTHOG_API_KEY: FIXTURE_KEY, POSTHOG_HOST: 'http://eu.i.posthog.com' })).toMatch(
      /POSTHOG_HOST: must be an https URL/,
    );
    const bad = msg({ POSTHOG_API_KEY: 'sk_live_SECRETVALUE123', POSTHOG_HOST: HOST });
    expect(bad).toMatch(/POSTHOG_API_KEY/);
    expect(bad).not.toContain('SECRETVALUE');
    expect(
      msg({ POSTHOG_API_KEY: FIXTURE_KEY, POSTHOG_HOST: HOST, ANALYTICS_PSEUDONYM_KEY: 'short' }),
    ).toMatch(/ANALYTICS_PSEUDONYM_KEY/);
    expect(msg({ ANALYTICS_SWEEP_SECONDS: '5' })).toMatch(/ANALYTICS_SWEEP_SECONDS/);
  });

  it('PostHog without a pseudonym key boots as a no-op with one warning (fail closed on privacy)', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const lines: string[] = [];
    const config = loadConfig({ ...base, POSTHOG_API_KEY: FIXTURE_KEY, POSTHOG_HOST: HOST });
    expect(analyticsMode(config)).toBe('disabled_missing_pseudonym_key');
    const app = await buildApp(config, { logger: createLogger({ sink: (l) => lines.push(l) }) });
    expect(app.analytics.enabled).toBe(false);
    await app.services.crm.upsertLead({ channel: 'web_chat' });
    await app.close();
    expect(fetchSpy).not.toHaveBeenCalled();
    const warns = lines.filter((l) => l.includes('ANALYTICS_PSEUDONYM_KEY'));
    expect(warns).toHaveLength(1);
    expect(lines.join('\n')).not.toContain(FIXTURE_KEY);
  });

  it('with key + host + pseudonym key the PostHog sink is enabled; without config there is no network', async () => {
    const fetchSpy = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetchSpy);
    const off = await buildApp(loadConfig(base), { logger: silentLogger });
    expect(off.analytics.enabled).toBe(false);
    await off.services.crm.upsertLead({ channel: 'web_chat' });
    await off.close();
    expect(fetchSpy).not.toHaveBeenCalled();

    const on = await buildApp(
      loadConfig({
        ...base,
        POSTHOG_API_KEY: FIXTURE_KEY,
        POSTHOG_HOST: HOST,
        ANALYTICS_PSEUDONYM_KEY: TEST_PSEUDONYM_KEY,
      }),
      { logger: silentLogger },
    );
    expect(on.analytics.enabled).toBe(true);
    await on.services.crm.upsertLead({ channel: 'web_chat' });
    await on.close(); // graceful shutdown flushes the queue
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe('end-to-end: personal data never reaches the serialized PostHog payload', () => {
  it('money path + KB gap with phone, e-mail, display name and NIT-like fixtures', async () => {
    const f = mockFetch();
    const sink = new PostHogAnalyticsSink({
      apiKey: FIXTURE_KEY,
      host: HOST,
      logger: silentLogger,
      fetchImpl: f.fn,
    });
    const h = await createHarness({ analyticsSink: sink });
    const lead = await h.call('sales', 'upsert_lead', {
      channel: 'whatsapp',
      handle: PHONE,
      display_name: NAME,
    });
    const { leadId, orderId, quoteId } = await quoteAndCharge(h);
    const data = await paidData(h, quoteId);
    await h.services.paymentEvents.ingest(
      kaiaWebhook({ eventId: 'evt_pii_1', type: 'charge.paid', data, at: h.clock.now() }),
    );
    await h.services.paymentEvents.processPending();
    await h.call('sales', 'confirm_provisioning_data', {
      order_id: orderId,
      values: { domain: 'example-customer.test', adminEmail: 'admin@example-customer.test' },
      read_back_values: { domain: 'example-customer.test', adminEmail: 'admin@example-customer.test' },
    });
    await h.call('attention', 'search_knowledge', {
      query: `Soy ${NAME}, ¿tienen soporte para astronautas? ${EMAIL} ${PHONE} NIT ${NIT}`,
    });
    await h.call('attention', 'report_unanswered_question', {
      question: `${NAME} ${EMAIL} ${NIT} ¿garantía lunar?`,
    });
    await sink.shutdown();

    const payload = f.bodies.join('\n');
    const charge = await h.repos.charges.getByQuote(quoteId);
    expect(payload).toContain('payment_confirmed');
    expect(payload).toContain('order_active');
    for (const leak of [
      PHONE,
      '59100000000',
      '70000001',
      EMAIL,
      'admin@',
      'example-customer',
      NAME,
      'Cliente Prueba',
      NIT,
      leadId,
      lead.data.lead_id,
      'astronautas',
      'lunar',
      charge?.providerReference ?? 'n/a',
      charge?.providerChargeId ?? 'n/a',
      charge?.qr?.payload ?? 'n/a',
    ]) {
      expect(payload).not.toContain(leak);
    }
  });
});
