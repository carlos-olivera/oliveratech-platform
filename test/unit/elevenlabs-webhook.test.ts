import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  ElevenLabsWebhookVerifier,
  parseElevenLabsSignature,
  signElevenLabsPayload,
} from '../../src/adapters/elevenlabs/webhook.js';
import { subjectKeyFor } from '../../src/application/web-conversation-service.js';
import { loadConfig } from '../../src/config/env.js';
import { createHttpServer } from '../../src/http/server.js';
import { AgentTokenAuthenticator } from '../../src/mcp/auth.js';
import {
  createHarness,
  deliverWa,
  elPostCall,
  type Harness,
  RecordingAnalyticsSink,
  signedEl,
  TEST_EL_SECRET,
  TEST_EL_SECRET_PREVIOUS,
  TEST_SUBJECT_PEPPER,
  TEST_WA_CUSTOMER,
  waInbound,
} from '../helpers/harness.js';

const NOW = new Date('2026-03-10T15:00:00.000Z');

describe('ElevenLabs-Signature verification (raw body, constant time)', () => {
  const v = new ElevenLabsWebhookVerifier({
    secret: TEST_EL_SECRET,
    previousSecret: TEST_EL_SECRET_PREVIOUS,
  });
  const body = JSON.stringify({ type: 'post_call_transcription', data: {} });
  const t = Math.floor(NOW.getTime() / 1000);
  const header = (secret: string, ts = t, raw = body) =>
    `t=${ts},v0=${signElevenLabsPayload(secret, ts, raw)}`;

  it('accepts a valid signature and the previous secret during rotation', () => {
    expect(v.verify(Buffer.from(body), header(TEST_EL_SECRET), NOW)).toEqual({ ok: true });
    expect(v.verify(Buffer.from(body), header(TEST_EL_SECRET_PREVIOUS), NOW)).toEqual({ ok: true });
  });

  it('rejects a wrong secret, a tampered raw body, and missing or malformed headers', () => {
    expect(v.verify(Buffer.from(body), header('wsec_some_other_secret_value_0'), NOW).ok).toBe(false);
    // Same JSON meaning, different bytes: the HMAC is over the raw body.
    const tampered = JSON.stringify({ data: {}, type: 'post_call_transcription' });
    expect(v.verify(Buffer.from(tampered), header(TEST_EL_SECRET), NOW)).toEqual({
      ok: false,
      reason: 'signature_mismatch',
    });
    expect(v.verify(Buffer.from(`${body} `), header(TEST_EL_SECRET), NOW).ok).toBe(false);
    expect(v.verify(Buffer.from(body), undefined, NOW)).toEqual({ ok: false, reason: 'missing_signature' });
    for (const bad of ['v0=abc', `t=${t}`, `t=x,v0=${'0'.repeat(64)}`, `t=${t},v0=zz`, ''])
      expect(v.verify(Buffer.from(body), bad, NOW).ok).toBe(false);
    expect(v.verify(Buffer.from(body), [header(TEST_EL_SECRET)], NOW).ok).toBe(false);
  });

  it('enforces the 30-minute timestamp tolerance (both directions)', () => {
    expect(v.verify(Buffer.from(body), header(TEST_EL_SECRET, t - 29 * 60), NOW).ok).toBe(true);
    expect(v.verify(Buffer.from(body), header(TEST_EL_SECRET, t - 31 * 60), NOW)).toEqual({
      ok: false,
      reason: 'timestamp_out_of_tolerance',
    });
    expect(v.verify(Buffer.from(body), header(TEST_EL_SECRET, t + 31 * 60), NOW).ok).toBe(false);
  });

  it('without a configured secret nothing verifies (fail closed)', () => {
    const none = new ElevenLabsWebhookVerifier({ secret: null });
    expect(none.verify(Buffer.from(body), header(TEST_EL_SECRET), NOW)).toEqual({
      ok: false,
      reason: 'not_configured',
    });
  });

  it('parses the signature header strictly', () => {
    expect(parseElevenLabsSignature(`t=1,v0=${'a'.repeat(64)}`)).toEqual({ t: 1, v0: ['a'.repeat(64)] });
    expect(parseElevenLabsSignature(`t=1,t=2,v0=${'a'.repeat(64)}`)).toBeNull();
  });

  it('parse never surfaces the transcript or handoff_token', () => {
    const p = v.parse(
      elPostCall({
        conversationId: 'conv_fixture_P01',
        startedAt: NOW,
        durationSecs: 61,
        handoffToken: 'T'.repeat(43),
      }),
    );
    expect(p.kind).toBe('transcription');
    const s = JSON.stringify(p);
    expect(s).not.toContain('TRANSCRIPT-SECRET-LINE');
    expect(s).not.toContain('TTTTTTTT');
    expect(v.parse({ type: 'post_call_audio', data: { full_audio: 'AAAA' } })).toEqual({
      kind: 'ignored',
      type: 'post_call_audio',
    });
    expect(v.parse({ type: 'post_call_transcription', data: {} })).toEqual({
      kind: 'invalid',
      reason: 'missing_fields',
    });
  });
});

async function postCall(h: Harness, payload: unknown, opts: { secret?: string; rawBody?: string } = {}) {
  return h.services.webConversations.ingestPostCall(signedEl(payload, { at: h.clock.now(), ...opts }));
}

/** Everything stored, as one string (to assert what must never be persisted). */
function dump(h: Harness): string {
  return JSON.stringify(h.memory?.snapshot()) + h.logLines.join('\n');
}

describe('post-call webhook ingestion', () => {
  it('records a usage row only (no transcript, no summary, no handoff_token) and is idempotent', async () => {
    const h = await createHarness({ web: { elevenlabs: true } });
    const start = new Date(h.clock.now().getTime() - 10 * 60_000);
    const payload = elPostCall({
      conversationId: 'conv_fixture_W01',
      startedAt: start,
      durationSecs: 125,
      handoffToken: 'H'.repeat(43),
    });
    expect(await postCall(h, payload)).toEqual({ status: 200, outcome: 'recorded' });
    const row = await h.repos.webConversations.get('conv_fixture_W01');
    expect(row).toEqual({
      conversationId: 'conv_fixture_W01',
      channel: 'web_voice',
      startedAt: new Date(Math.floor(start.getTime() / 1000) * 1000),
      durationSecs: 125,
      leadId: null,
      handoffId: null,
      subjectKey: subjectKeyFor(TEST_SUBJECT_PEPPER, 'sid_fixture_browser_0001'),
      callSuccessful: 'success',
      recordedAt: h.clock.now(),
    });
    const all = dump(h);
    expect(all).toContain('conv_fixture_W01'); // the dump really covers the stored rows
    expect(all).not.toContain('TRANSCRIPT-SECRET-LINE');
    expect(all).not.toContain('plan de correo'); // summary not stored without a lead
    expect(all).not.toContain('HHHHHHHH');
    expect(all).not.toContain('sid_fixture_browser_0001');
    expect(
      await h.repos.webConversations.list({ from: new Date(0), to: new Date(8e15), limit: 10 }),
    ).toHaveLength(1);

    expect(await postCall(h, payload)).toEqual({ status: 200, outcome: 'duplicate' });
    expect(
      await h.repos.webConversations.list({ from: new Date(0), to: new Date(8e15), limit: 10 }),
    ).toHaveLength(1);
  });

  it('chat mode → web_chat; missing mode counts as voice; missing sid → no subject key', async () => {
    const h = await createHarness({ web: { elevenlabs: true } });
    await postCall(
      h,
      elPostCall({
        conversationId: 'conv_fixture_C01',
        startedAt: h.clock.now(),
        durationSecs: 30,
        mode: 'chat',
      }),
    );
    await postCall(
      h,
      elPostCall({
        conversationId: 'conv_fixture_C02',
        startedAt: h.clock.now(),
        durationSecs: 30,
        mode: null,
        sid: null,
      }),
    );
    expect((await h.repos.webConversations.get('conv_fixture_C01'))?.channel).toBe('web_chat');
    expect(await h.repos.webConversations.get('conv_fixture_C02')).toMatchObject({
      channel: 'web_voice',
      subjectKey: null,
    });
  });

  it('writes the redacted summary as an internal CRM note when the conversation is linked to a lead', async () => {
    const h = await createHarness({ whatsapp: true, web: { elevenlabs: true } });
    await deliverWa(h, waInbound({ at: h.clock.now(), text: 'hola' }));
    const lead = await h.repos.leads.findByContact('whatsapp', `+${TEST_WA_CUSTOMER}`);
    const thread = (await h.repos.threads.listForLead(lead!.id))[0]!;
    const link = await h.call('attention', 'create_handoff_link', { thread_id: thread.id, reason: 'quote' });
    const token = new URL(link.data.url as string).searchParams.get('h') as string;
    await h.executor.execute(
      { agentId: 'web', role: 'web_attention' },
      'resume_handoff',
      { token },
      'cid:1',
      'conv_fixture_L01',
    );
    const before = await h.repos.leads.get(lead!.id);
    const r = await postCall(
      h,
      elPostCall({
        conversationId: 'conv_fixture_L01',
        startedAt: h.clock.now(),
        durationSecs: 200,
        summary: `Cliente pidió cotización; su correo es cliente@example.com. ${'x'.repeat(3000)}`,
        handoffToken: token,
      }),
    );
    expect(r.status).toBe(200);
    expect(await h.repos.webConversations.get('conv_fixture_L01')).toMatchObject({
      leadId: lead!.id,
      handoffId: link.data.handoff_id,
    });
    const notes = (await h.repos.interactions.listForLead(lead!.id)).filter(
      (i) => i.direction === 'internal_note',
    );
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ agentId: 'system:elevenlabs-webhook', verified: false });
    expect(notes[0]!.summary.length).toBeLessThanOrEqual(2000);
    expect(notes[0]!.summary).toContain('[REDACTED_EMAIL]');
    const noteThread = await h.repos.threads.get(notes[0]!.threadId);
    expect(noteThread).toMatchObject({ channel: 'web_voice', initiatedBy: 'business', lastInboundAt: null });
    // Nothing else about the lead moved.
    expect((await h.repos.leads.get(lead!.id))?.stage).toBe(before?.stage);
    expect(dump(h)).toContain('Cliente pidió cotización');
    expect(dump(h)).not.toContain('TRANSCRIPT-SECRET-LINE');
    expect(dump(h)).not.toContain(token);
  });

  it('ignores non allow-listed agents, audio and initiation-failure events (200, nothing stored)', async () => {
    const h = await createHarness({ web: { elevenlabs: true } });
    const at = h.clock.now();
    expect(
      await postCall(
        h,
        elPostCall({
          conversationId: 'conv_fixture_X01',
          startedAt: at,
          durationSecs: 9,
          agentId: 'agent_other',
        }),
      ),
    ).toEqual({ status: 200, outcome: 'ignored:agent' });
    expect(
      await postCall(h, {
        type: 'post_call_audio',
        data: { conversation_id: 'conv_fixture_X02', full_audio: 'AAAA' },
      }),
    ).toEqual({
      status: 200,
      outcome: 'ignored:post_call_audio',
    });
    expect(await postCall(h, { type: 'call_initiation_failure', data: {} })).toEqual({
      status: 200,
      outcome: 'ignored:call_initiation_failure',
    });
    expect(await h.repos.webConversations.list({ from: new Date(0), to: new Date(8e15), limit: 10 })).toEqual(
      [],
    );
    expect(h.logLines.some((l) => l.includes('non allow-listed agent'))).toBe(true);
  });

  it('rejects bad signatures (401) before parsing and malformed verified bodies (400)', async () => {
    const h = await createHarness({ web: { elevenlabs: true } });
    const p = elPostCall({ conversationId: 'conv_fixture_R01', startedAt: h.clock.now(), durationSecs: 9 });
    expect((await postCall(h, p, { secret: 'wsec_wrong_secret_for_this_test_0' })).status).toBe(401);
    expect((await postCall(h, p, { rawBody: '{not json' })).status).toBe(400);
    expect(await h.repos.webConversations.get('conv_fixture_R01')).toBeNull();
    const disabled = await createHarness();
    expect((await postCall(disabled, p)).status).toBe(404);
  });

  it('emits web_conversation_started (at start time) and voice_minutes, pseudonymous and PII-free', async () => {
    const sink = new RecordingAnalyticsSink();
    const h = await createHarness({ web: { elevenlabs: true }, analyticsSink: sink });
    const start = new Date(h.clock.now().getTime() - 20 * 60_000);
    await postCall(
      h,
      elPostCall({ conversationId: 'conv_fixture_A01', startedAt: start, durationSecs: 530 }),
    );
    await postCall(
      h,
      elPostCall({ conversationId: 'conv_fixture_A02', startedAt: start, durationSecs: 70, mode: 'chat' }),
    );
    await postCall(
      h,
      elPostCall({ conversationId: 'conv_fixture_A01', startedAt: start, durationSecs: 530 }),
    ); // dup
    expect(sink.events.map((e) => [e.event, e.properties])).toEqual([
      ['web_conversation_started', { channel: 'web_voice', via_handoff: false }],
      ['voice_minutes', { minutes: 8.8, over_limit: true }],
      ['web_conversation_started', { channel: 'web_chat', via_handoff: false }],
    ]);
    expect(sink.events[0]!.timestamp).toEqual(new Date(Math.floor(start.getTime() / 1000) * 1000));
    for (const e of sink.events) {
      expect(e.distinctId).toMatch(/^s_[0-9a-f]{24}$/);
      expect(JSON.stringify(e)).not.toContain('sid_fixture');
    }
  });
});

describe('HTTP: POST /webhooks/elevenlabs/post-call', () => {
  async function start(enabled: boolean) {
    const h = await createHarness({ web: { elevenlabs: enabled } });
    const server = createHttpServer({
      services: h.services,
      executor: h.executor,
      authenticator: new AgentTokenAuthenticator(h.repos.agents),
      logger: h.logger,
      options: {
        mcpMaxBodyBytes: 64 * 1024,
        webhookMaxBodyBytes: 8 * 1024,
        webhookPath: '/webhooks/payments/kaia-pay',
        elevenlabs: enabled ? { maxBodyBytes: 16 * 1024 } : null,
      },
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { h, base, close: () => new Promise<void>((r) => server.close(() => r())) };
  }

  it('200 when verified, 401 without detail otherwise, 413 when too large, 405 for GET', async () => {
    const { h, base, close } = await start(true);
    try {
      const p = elPostCall({
        conversationId: 'conv_fixture_H01',
        startedAt: h.clock.now(),
        durationSecs: 40,
      });
      const s = signedEl(p, { at: h.clock.now() });
      const post = (sig: string, body: Buffer | string) =>
        fetch(`${base}/webhooks/elevenlabs/post-call`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'elevenlabs-signature': sig },
          body,
        });
      const ok = await post(s.signature, s.rawBody);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ ok: true });
      const bad = await post(
        `t=${Math.floor(h.clock.now().getTime() / 1000)},v0=${'0'.repeat(64)}`,
        s.rawBody,
      );
      expect(bad.status).toBe(401);
      expect(await bad.json()).toEqual({ ok: false });
      expect((await post(s.signature, 'x'.repeat(17 * 1024))).status).toBe(413);
      expect((await fetch(`${base}/webhooks/elevenlabs/post-call`)).status).toBe(405);
    } finally {
      await close();
    }
  });

  it('the route does not exist when ElevenLabs is disabled', async () => {
    const { base, close } = await start(false);
    try {
      expect(
        (await fetch(`${base}/webhooks/elevenlabs/post-call`, { method: 'POST', body: '{}' })).status,
      ).toBe(404);
    } finally {
      await close();
    }
  });
});

describe('ElevenLabs configuration', () => {
  it('requires the webhook secret, agent allow-list and a subject pepper when enabled', () => {
    expect(() => loadConfig({ ELEVENLABS_ENABLED: 'true' })).toThrow(
      /ELEVENLABS_WEBHOOK_SECRET[\s\S]*ELEVENLABS_AGENT_IDS[\s\S]*WEB_SUBJECT_PEPPER/,
    );
    const c = loadConfig({
      ELEVENLABS_ENABLED: 'true',
      ELEVENLABS_WEBHOOK_SECRET: 'wsec_REPLACE_ME_FIXTURE_0',
      ELEVENLABS_AGENT_IDS: 'agent_a, agent_b',
      WEB_SUBJECT_PEPPER: TEST_SUBJECT_PEPPER,
    });
    expect(c.ELEVENLABS_AGENT_IDS).toEqual(['agent_a', 'agent_b']);
    expect(c.VOICE_MONTHLY_CAP_MINUTES).toBe(120);
    expect(c.VOICE_MAX_CALL_SECONDS).toBe(480);
    expect(c.VOICE_WARN_AT_SECONDS).toBe(420);
    expect(c.CHAT_MAX_SESSION_SECONDS).toBe(1200);
    expect(c.VOICE_INACTIVITY_SECONDS).toBe(45);
    expect(c.CHAT_INACTIVITY_SECONDS).toBe(300);
    expect(c.VOICE_CALLS_PER_SUBJECT_PER_DAY).toBe(3);
    expect(c.VOICE_FORCE_OFF).toBe(false);
    expect(c.HANDOFF_TTL_HOURS).toBe(24);
    expect(c.PUBLIC_WEB_BASE_URL).toBe('https://www.example.com');
  });

  it('PUBLIC_WEB_BASE_URL must be https without a trailing slash; origins must be bare https origins', () => {
    expect(() => loadConfig({ PUBLIC_WEB_BASE_URL: 'http://www.example.test' })).toThrow(
      /PUBLIC_WEB_BASE_URL/,
    );
    expect(() => loadConfig({ PUBLIC_WEB_BASE_URL: 'https://www.example.test/' })).toThrow(
      /PUBLIC_WEB_BASE_URL/,
    );
    expect(() => loadConfig({ WEB_ALLOWED_ORIGINS: 'https://www.example.test/path' })).toThrow(
      /WEB_ALLOWED_ORIGINS/,
    );
    expect(() => loadConfig({ WEB_ALLOWED_ORIGIN_PATTERN: 'oliveratech' })).toThrow(
      /WEB_ALLOWED_ORIGIN_PATTERN/,
    );
    expect(() => loadConfig({ WEB_ALLOWED_ORIGIN_PATTERN: '^https://a\\.test|evil$' })).toThrow(
      /WEB_ALLOWED_ORIGIN_PATTERN/,
    );
    expect(() => loadConfig({ VOICE_WARN_AT_SECONDS: '500' })).toThrow(/VOICE_WARN_AT_SECONDS/);
  });

  it('production has no host or voice-cap defaults: required by name when the feature is enabled', () => {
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
    const el = {
      ...prod,
      ELEVENLABS_ENABLED: 'true',
      ELEVENLABS_WEBHOOK_SECRET: 'wsec_REPLACE_ME_FIXTURE_0',
      ELEVENLABS_AGENT_IDS: 'agent_a',
      WEB_SUBJECT_PEPPER: TEST_SUBJECT_PEPPER,
    };
    const web = {
      PUBLIC_WEB_BASE_URL: 'https://www.example.test',
      WEB_ALLOWED_ORIGINS: 'https://www.example.test',
      WEB_ALLOWED_ORIGIN_PATTERN: '^https://[a-z0-9-]+\\.example\\.test$',
      VOICE_MONTHLY_CAP_MINUTES: '60',
    };
    for (const k of Object.keys(web) as Array<keyof typeof web>) {
      const env: Record<string, string> = { ...el, ...web };
      delete env[k];
      expect(() => loadConfig(env)).toThrow(new RegExp(`${k}: required in production`));
    }
    const c = loadConfig({ ...el, ...web });
    expect(c.VOICE_MONTHLY_CAP_MINUTES).toBe(60);
    expect(c.WEB_ALLOWED_ORIGINS).toEqual(['https://www.example.test']);
    // WhatsApp → web handoff links need the public website too.
    expect(() =>
      loadConfig({
        ...prod,
        WHATSAPP_ENABLED: 'true',
        WHATSAPP_VERIFY_TOKEN: 'verify-token-fixture-0',
        WHATSAPP_APP_SECRET: 'app-secret-fixture-000',
        WHATSAPP_ACCESS_TOKEN: 'access-token-fixture-0000000000000',
        WHATSAPP_PHONE_NUMBER_ID: '100000000000001',
        WHATSAPP_WABA_ID: '100000000000002',
      }),
    ).toThrow(/PUBLIC_WEB_BASE_URL: required in production/);
    // Analytics relay origins: only while the relay is active.
    const ph = { POSTHOG_API_KEY: 'phc_fixture', POSTHOG_HOST: 'https://eu.i.posthog.com' };
    expect(() => loadConfig({ ...prod, ...ph })).toThrow(/ANALYTICS_RELAY_ORIGINS: required in production/);
    expect(loadConfig({ ...prod, ...ph, ANALYTICS_RELAY_ENABLED: 'false' }).ANALYTICS_RELAY_ENABLED).toBe(
      false,
    );
    // Features off: production boots without any of them.
    expect(loadConfig(prod).PUBLIC_WEB_BASE_URL).toBe('https://www.example.com');
  });
});
