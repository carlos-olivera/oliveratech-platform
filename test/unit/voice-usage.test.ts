import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { subjectKeyFor } from '../../src/application/web-conversation-service.js';
import { sanitizeAnalyticsEvent } from '../../src/domain/analytics.js';
import type { WebConversationRecord } from '../../src/domain/model.js';
import {
  addBoliviaDays,
  boliviaDay,
  boliviaDayRange,
  boliviaMonth,
  boliviaMonthRange,
  isBoliviaBusinessHours,
} from '../../src/domain/time.js';
import { type AlarmInput, computeChannelAlarms, voiceAvailability } from '../../src/domain/web-agent.js';
import { createHttpServer } from '../../src/http/server.js';
import { AgentTokenAuthenticator } from '../../src/mcp/auth.js';
import { AGENT_ROLES } from '../../src/domain/model.js';
import { ROLE_TOOLS } from '../../src/mcp/roles.js';
import {
  createHarness,
  deliverWa,
  type Harness,
  TEST_SUBJECT_PEPPER,
  TEST_WA_CUSTOMER,
  waInbound,
} from '../helpers/harness.js';

// 2026-03-10 is a Tuesday. La Paz = UTC−4 (no DST).
const TUE_0900 = new Date('2026-03-10T13:00:00Z');
const TUE_0859 = new Date('2026-03-10T12:59:00Z');
const TUE_1759 = new Date('2026-03-10T21:59:00Z');
const TUE_1800 = new Date('2026-03-10T22:00:00Z');
const SAT_1000 = new Date('2026-03-14T14:00:00Z');
const CFG = { callsPerSubjectPerDay: 3, forceOff: false };

describe('La Paz calendar helpers', () => {
  it('days and months follow UTC−4', () => {
    expect(boliviaDay(new Date('2026-04-01T03:59:59Z'))).toBe('2026-03-31');
    expect(boliviaDay(new Date('2026-04-01T04:00:00Z'))).toBe('2026-04-01');
    expect(boliviaMonth(new Date('2026-04-01T03:59:59Z'))).toBe('2026-03');
    expect(boliviaMonthRange('2026-12')).toEqual({
      from: new Date('2026-12-01T04:00:00Z'),
      to: new Date('2027-01-01T04:00:00Z'),
    });
    expect(boliviaDayRange('2026-03-10')).toEqual({
      from: new Date('2026-03-10T04:00:00Z'),
      to: new Date('2026-03-11T04:00:00Z'),
    });
    expect(addBoliviaDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(() => boliviaMonthRange('2026-13')).toThrow();
  });

  it('business hours are Mon–Fri 09:00–18:00 La Paz', () => {
    expect([TUE_0859, TUE_0900, TUE_1759, TUE_1800, SAT_1000].map((d) => isBoliviaBusinessHours(d))).toEqual([
      false,
      true,
      true,
      false,
      false,
    ]);
  });
});

describe('voiceAvailability', () => {
  it('below 80 % of the cap: normal, any time', () => {
    expect(voiceAvailability(SAT_1000, 319.6, 400, 0, CFG)).toEqual({
      voice_enabled: true,
      voice_mode: 'normal',
      reason: 'ok',
    });
  });

  it('at 80 %: business hours only (weekday inside → ok; after hours / weekend → disabled)', () => {
    expect(voiceAvailability(TUE_0900, 320, 400, 0, CFG)).toEqual({
      voice_enabled: true,
      voice_mode: 'business_hours',
      reason: 'ok',
    });
    for (const at of [TUE_1800, TUE_0859, SAT_1000])
      expect(voiceAvailability(at, 320, 400, 0, CFG)).toEqual({
        voice_enabled: false,
        voice_mode: 'business_hours',
        reason: 'outside_business_hours',
      });
  });

  it('at 100 %: off until next month (chat is not affected here)', () => {
    expect(voiceAvailability(TUE_0900, 400, 400, 0, CFG)).toEqual({
      voice_enabled: false,
      voice_mode: 'off',
      reason: 'monthly_cap',
    });
    expect(voiceAvailability(TUE_0900, 0, 0, 0, CFG).reason).toBe('monthly_cap');
  });

  it('subject daily limit (3 calls per La Paz day) and the kill switch', () => {
    expect(voiceAvailability(TUE_0900, 10, 400, 2, CFG).voice_enabled).toBe(true);
    expect(voiceAvailability(TUE_0900, 10, 400, 3, CFG)).toEqual({
      voice_enabled: false,
      voice_mode: 'normal',
      reason: 'subject_daily_limit',
    });
    expect(voiceAvailability(TUE_0900, 0, 400, 0, { ...CFG, forceOff: true })).toEqual({
      voice_enabled: false,
      voice_mode: 'off',
      reason: 'forced_off',
    });
  });
});

describe('computeChannelAlarms', () => {
  const base: AlarmInput = {
    voiceMinutesMonth: 0,
    voiceCapMinutes: 400,
    todayMinutes: 0,
    dailyAvgMinutes: 0,
    historyDays: 30,
    elevenlabsRemainingPct: null,
    whatsappServiceSent: 0,
    whatsappWarnAt: 800,
    marketingSentUnapproved: 0,
  };
  const codes = (p: Partial<AlarmInput>) =>
    computeChannelAlarms({ ...base, ...p }).map((a) => `${a.code}:${a.level}`);

  it('cap thresholds: 50 % info, 80 % warn, 100 % critical (only the highest)', () => {
    expect(codes({ voiceMinutesMonth: 199 })).toEqual([]);
    expect(codes({ voiceMinutesMonth: 200 })).toEqual(['voice_cap_50:info']);
    expect(codes({ voiceMinutesMonth: 320 })).toEqual(['voice_cap_80:warn']);
    expect(codes({ voiceMinutesMonth: 400 })).toEqual(['voice_cap_100:critical']);
    expect(computeChannelAlarms({ ...base, voiceMinutesMonth: 400 })[0]?.message_es).toMatch(
      /chat sigue activo/,
    );
  });

  it('daily spike: > 3× average, ≥ 7 days of history and ≥ 10 min today', () => {
    expect(codes({ todayMinutes: 31, dailyAvgMinutes: 10, historyDays: 7 })).toEqual([
      'voice_daily_spike:warn',
    ]);
    expect(codes({ todayMinutes: 30, dailyAvgMinutes: 10, historyDays: 7 })).toEqual([]);
    expect(codes({ todayMinutes: 31, dailyAvgMinutes: 10, historyDays: 6 })).toEqual([]);
    expect(codes({ todayMinutes: 9.9, dailyAvgMinutes: 1, historyDays: 30 })).toEqual([]);
    expect(codes({ todayMinutes: 10, dailyAvgMinutes: 0, historyDays: 30 })).toEqual([
      'voice_daily_spike:warn',
    ]);
  });

  it('credits < 20 %, WhatsApp ≥ warn threshold, marketing without approval', () => {
    expect(codes({ elevenlabsRemainingPct: 0.19 })).toEqual(['elevenlabs_credits_low:critical']);
    expect(codes({ elevenlabsRemainingPct: 0.2 })).toEqual([]);
    expect(codes({ whatsappServiceSent: 799 })).toEqual([]);
    expect(codes({ whatsappServiceSent: 800 })).toEqual(['whatsapp_free_tier_80:warn']);
    expect(codes({ marketingSentUnapproved: 1 })).toEqual(['whatsapp_marketing_unapproved:critical']);
    for (const a of computeChannelAlarms({
      ...base,
      elevenlabsRemainingPct: 0.1,
      marketingSentUnapproved: 2,
    }))
      expect(a.message_es.length).toBeGreaterThan(10);
  });
});

/** Inserts a finished web conversation directly (as the webhook would). */
async function seed(h: Harness, o: Partial<WebConversationRecord> & { id: string; at: Date; secs: number }) {
  await h.repos.webConversations.insertIfNew({
    conversationId: o.id,
    channel: o.channel ?? 'web_voice',
    startedAt: o.at,
    durationSecs: o.secs,
    leadId: null,
    handoffId: null,
    subjectKey: o.subjectKey ?? null,
    callSuccessful: 'success',
    recordedAt: o.at,
  });
}

describe('get_channel_usage', () => {
  async function scenario(opts: { cap?: number; account?: { subscription(): Promise<unknown> } } = {}) {
    const h = await createHarness({
      whatsapp: true,
      clock: undefined,
      web: {
        voice: { monthlyCapMinutes: opts.cap ?? 400 },
        account: (opts.account as never) ?? null,
      },
    });
    h.clock.set('2026-03-10T16:00:00Z'); // Tue 12:00 La Paz
    const subject = subjectKeyFor(TEST_SUBJECT_PEPPER, 'sid_fixture_browser_0001');
    for (let d = 1; d <= 9; d++)
      await seed(h, { id: `conv_hist_${d}`, at: new Date(`2026-03-0${d}T15:00:00Z`), secs: 300 });
    for (let i = 0; i < 3; i++)
      await seed(h, {
        id: `conv_today_${i}`,
        at: new Date(`2026-03-10T1${3 + i}:00:00Z`),
        secs: 600,
        subjectKey: subject,
      });
    await seed(h, {
      id: 'conv_chat_1',
      at: new Date('2026-03-05T15:00:00Z'),
      secs: 900,
      channel: 'web_chat',
    });
    await seed(h, {
      id: 'conv_chat_2',
      at: new Date('2026-03-10T15:00:00Z'),
      secs: 100,
      channel: 'web_chat',
    });
    // Late on 2026-02-28 La Paz (= 1 Mar UTC): February, not March.
    await seed(h, { id: 'conv_feb', at: new Date('2026-03-01T03:30:00Z'), secs: 120 });
    // Handoffs: two links (the second revokes the first), one redeemed.
    await deliverWa(h, waInbound({ at: h.clock.now(), text: 'hola' }));
    const lead = await h.repos.leads.findByContact('whatsapp', `+${TEST_WA_CUSTOMER}`);
    const thread = (await h.repos.threads.listForLead(lead!.id))[0]!;
    await h.call('attention', 'create_handoff_link', { thread_id: thread.id, reason: 'quote' });
    const second = await h.call('attention', 'create_handoff_link', {
      thread_id: thread.id,
      reason: 'quote',
    });
    await h.call('web_attention', 'resume_handoff', {
      token: new URL(second.data.url).searchParams.get('h'),
    });
    return h;
  }

  it('reports voice, chat, handoff, WhatsApp, credits and last-7-days figures (La Paz month)', async () => {
    const h = await scenario();
    const r = await h.call('ceo', 'get_channel_usage', {});
    expect(r.ok).toBe(true);
    const d = r.data;
    expect(d.month).toBe('2026-03');
    expect(d.reference_day).toBe('2026-03-10');
    expect(d.voice).toMatchObject({
      minutes_month: 75,
      cap_minutes: 400,
      pct: 0.188,
      mode: 'normal',
      calls_month: 12,
      chat_conversations_month: 2,
      // History starts with the first voice call ever (28 Feb La Paz): 10 previous days, 47 min.
      daily_avg_minutes: 4.7,
      history_days: 10,
      today_minutes: 30,
      subjects_over_daily_limit_today: 1,
    });
    expect(d.voice.daily).toHaveLength(30);
    expect(d.voice.daily[0]).toEqual({ day: '2026-02-09', minutes: 0 });
    expect(d.voice.daily.at(-1)).toEqual({ day: '2026-03-10', minutes: 30 });
    expect(d.voice.daily.find((x: { day: string }) => x.day === '2026-02-28')).toEqual({
      day: '2026-02-28',
      minutes: 2,
    });
    expect(d.handoff).toEqual({ links_sent: 2, links_opened: 1, deflection_rate: 0.5 });
    expect(d.whatsapp).toMatchObject({
      service_sent: 0,
      free_service_monthly: 1000,
      warn_at: 800,
      marketing_sent_unapproved: 0,
    });
    expect(d.elevenlabs_credits).toEqual({ status: 'unknown', remaining_pct: null });
    expect(d.alarms.map((a: { code: string }) => a.code)).toEqual(['voice_daily_spike']);
    expect(d.weekly_report_due).toBe(false);
    expect(d.last_7_days).toMatchObject({
      from_day: '2026-03-04',
      to_day: '2026-03-10',
      voice_minutes: 60,
      conversations_by_channel: { web_voice: 9, web_chat: 2, whatsapp: 1 },
      handoffs_sent: 2,
      handoffs_opened: 1,
      elevenlabs_credits_status: 'unknown',
    });
    // February: 2 minutes (the late-evening La Paz call), reference day = last day of the month.
    const feb = await h.call('qa', 'get_channel_usage', { month: '2026-02' });
    expect(feb.data.reference_day).toBe('2026-02-28');
    expect(feb.data.voice.minutes_month).toBe(2);
  });

  it('cap alarms, WhatsApp threshold, unapproved marketing and credits', async () => {
    const h = await scenario({
      cap: 90,
      account: { subscription: async () => ({ characterCount: 90, characterLimit: 100 }) },
    });
    for (let i = 0; i < 800; i++) await h.repos.whatsappUsage.increment('2026-03', 'service');
    const now = h.clock.now();
    const lead = (await h.call('marketing', 'upsert_lead', { channel: 'email' })).data.lead_id;
    const msg = (id: string, decidedBy: string) => ({
      id,
      leadId: lead,
      threadId: null,
      channel: 'email' as const,
      kind: 'marketing' as const,
      templateId: null,
      orderId: null,
      body: 'promo',
      band: 'draft_for_approval' as const,
      reasons: [],
      status: 'sent' as const,
      createdBy: 'agent-marketing',
      createdAt: now,
      decidedBy,
      decidedAt: now,
    });
    await h.repos.outbox.insert(msg('msg_mk_1', 'system:send-policy'));
    await h.repos.outbox.insert(msg('msg_mk_2', 'board:owner'));
    const d = (await h.call('finance_supervisor', 'get_channel_usage', {})).data;
    expect(d.voice.mode).toBe('business_hours');
    expect(d.elevenlabs_credits).toEqual({ status: 'low', remaining_pct: 0.1 });
    expect(d.whatsapp).toMatchObject({ service_sent: 800, marketing_sent_unapproved: 1 });
    expect(d.alarms.map((a: { code: string; level: string }) => `${a.code}:${a.level}`)).toEqual([
      'voice_cap_80:warn',
      'voice_daily_spike:warn',
      'elevenlabs_credits_low:critical',
      'whatsapp_free_tier_80:warn',
      'whatsapp_marketing_unapproved:critical',
    ]);
    const capped = await scenario({ cap: 70 });
    const c = (await capped.call('ceo', 'get_channel_usage', {})).data;
    expect(c.voice.mode).toBe('off');
    expect(c.alarms[0]).toMatchObject({ code: 'voice_cap_100', level: 'critical' });
  });

  it('a failing credits endpoint never fails the tool', async () => {
    const h = await scenario({ account: { subscription: async () => Promise.reject(new Error('boom')) } });
    const r = await h.call('ceo', 'get_channel_usage', {});
    expect(r.data.elevenlabs_credits).toEqual({ status: 'unknown', remaining_pct: null });
  });

  it('roles: ceo, finance_supervisor and qa only; strict month input', async () => {
    expect(AGENT_ROLES.filter((r) => ROLE_TOOLS[r].includes('get_channel_usage'))).toEqual([
      'finance_supervisor',
      'ceo',
      'qa',
    ]);
    const h = await createHarness();
    for (const role of AGENT_ROLES.filter((r) => !['ceo', 'finance_supervisor', 'qa'].includes(r)))
      expect((await h.call(role, 'get_channel_usage', {})).error.code).toBe('forbidden');
    for (const month of ['2026-13', '2026-3', 'march'])
      expect((await h.call('ceo', 'get_channel_usage', { month })).error.code).toBe('invalid_input');
    expect((await h.call('ceo', 'get_channel_usage', { month: '2026-03', amount: 1 })).error.code).toBe(
      'invalid_input',
    );
  });

  it('weekly_report_due on Mondays (La Paz)', async () => {
    const h = await createHarness();
    h.clock.set('2026-03-16T03:00:00Z'); // Monday in UTC, still Sunday 23:00 in La Paz
    expect((await h.call('ceo', 'get_channel_usage', {})).data.weekly_report_due).toBe(false);
    h.clock.set('2026-03-16T13:00:00Z'); // Monday 09:00 La Paz
    expect((await h.call('ceo', 'get_channel_usage', {})).data.weekly_report_due).toBe(true);
  });
});

describe('GET /public/web-agent/status', () => {
  async function start(opts: { rate?: number; cap?: number } = {}) {
    const h = await createHarness({
      web: { elevenlabs: true, voice: { monthlyCapMinutes: opts.cap ?? 400 } },
    });
    h.clock.set(TUE_0900);
    const server = createHttpServer({
      services: h.services,
      executor: h.executor,
      authenticator: new AgentTokenAuthenticator(h.repos.agents),
      logger: h.logger,
      options: {
        mcpMaxBodyBytes: 64 * 1024,
        webhookMaxBodyBytes: 8 * 1024,
        webhookPath: '/webhooks/payments/kaia-pay',
        publicStatus: {
          allowedOrigins: ['https://www.oliveratech.com', 'https://oliveratech.com'],
          originPattern: /^https:\/\/[a-z0-9-]+\.oliveratech\.pages\.dev$/,
          ratePerMinute: opts.rate ?? 100,
          trustProxy: false,
        },
      },
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/public/web-agent/status`;
    return { h, base, close: () => new Promise<void>((r) => server.close(() => r())) };
  }
  const SID = 'sid_fixture_browser_0001';

  it('returns availability and limits only, no-store, with CORS for allowed origins', async () => {
    const { base, close } = await start();
    try {
      const res = await fetch(`${base}?sid=${SID}`, { headers: { origin: 'https://www.oliveratech.com' } });
      expect(res.status).toBe(200);
      expect(res.headers.get('access-control-allow-origin')).toBe('https://www.oliveratech.com');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.json()).toEqual({
        chat_enabled: true,
        voice_enabled: true,
        voice_mode: 'normal',
        reason: 'ok',
        limits: {
          voice_max_call_seconds: 480,
          voice_warn_at_seconds: 420,
          chat_max_session_seconds: 1200,
          voice_inactivity_seconds: 45,
          chat_inactivity_seconds: 300,
          voice_calls_per_day: 3,
        },
        voice_calls_today: 0,
      });
      const preview = await fetch(`${base}?sid=${SID}`, {
        headers: { origin: 'https://feature-x.oliveratech.pages.dev' },
      });
      expect(preview.headers.get('access-control-allow-origin')).toBe(
        'https://feature-x.oliveratech.pages.dev',
      );
      // No Origin (server-to-server): served without CORS headers.
      const plain = await fetch(`${base}?sid=${SID}`);
      expect(plain.status).toBe(200);
      expect(plain.headers.get('access-control-allow-origin')).toBeNull();
    } finally {
      await close();
    }
  });

  it('denies other origins, other methods and malformed sids; answers preflight', async () => {
    const { base, close } = await start();
    try {
      for (const origin of [
        'https://evil.example.test',
        'http://www.oliveratech.com',
        'https://x.oliveratech.pages.dev.evil.test',
        'https://a.b.oliveratech.pages.dev',
      ]) {
        const r = await fetch(`${base}?sid=${SID}`, { headers: { origin } });
        expect({ origin, status: r.status }).toEqual({ origin, status: 403 });
        expect(r.headers.get('access-control-allow-origin')).toBeNull();
      }
      const pre = await fetch(base, { method: 'OPTIONS', headers: { origin: 'https://oliveratech.com' } });
      expect(pre.status).toBe(204);
      expect(pre.headers.get('access-control-allow-methods')).toBe('GET, OPTIONS');
      expect(
        (await fetch(base, { method: 'OPTIONS', headers: { origin: 'https://evil.example.test' } })).status,
      ).toBe(403);
      expect((await fetch(`${base}?sid=${SID}`, { method: 'POST', body: '{}' })).status).toBe(405);
      for (const sid of ['short', 'x'.repeat(65), 'bad sid with spaces!!', ''])
        expect((await fetch(`${base}?sid=${encodeURIComponent(sid)}`)).status).toBe(400);
    } finally {
      await close();
    }
  });

  it('behind a trusted proxy the limit keys on the last X-Forwarded-For entry (client entries are spoofable)', async () => {
    const h = await createHarness({ web: { elevenlabs: true } });
    const server = createHttpServer({
      services: h.services,
      executor: h.executor,
      authenticator: new AgentTokenAuthenticator(h.repos.agents),
      logger: h.logger,
      options: {
        mcpMaxBodyBytes: 64 * 1024,
        webhookMaxBodyBytes: 8 * 1024,
        webhookPath: '/webhooks/payments/kaia-pay',
        publicStatus: { allowedOrigins: [], originPattern: null, ratePerMinute: 2, trustProxy: true },
      },
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/public/web-agent/status?sid=${SID}`;
    try {
      const codes = [];
      for (let i = 0; i < 3; i++)
        codes.push((await fetch(base, { headers: { 'x-forwarded-for': `10.0.0.${i}, 192.0.2.7` } })).status);
      expect(codes).toEqual([200, 200, 429]);
      expect((await fetch(base, { headers: { 'x-forwarded-for': '192.0.2.8' } })).status).toBe(200);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('rate limits per IP', async () => {
    const { base, close } = await start({ rate: 3 });
    try {
      const codes = [];
      for (let i = 0; i < 4; i++) codes.push((await fetch(`${base}?sid=${SID}`)).status);
      expect(codes).toEqual([200, 200, 200, 429]);
    } finally {
      await close();
    }
  });

  it('counts the subject calls of the La Paz day and applies the monthly cap', async () => {
    const { h, base, close } = await start({ cap: 400 });
    try {
      const key = subjectKeyFor(TEST_SUBJECT_PEPPER, SID);
      for (let i = 0; i < 3; i++)
        await seed(h, {
          id: `conv_s_${i}`,
          at: new Date(TUE_0900.getTime() - (i + 1) * 60_000),
          secs: 60,
          subjectKey: key,
        });
      // Yesterday (La Paz) does not count.
      await seed(h, { id: 'conv_s_y', at: new Date('2026-03-10T03:30:00Z'), secs: 60, subjectKey: key });
      const mine = (await (await fetch(`${base}?sid=${SID}`)).json()) as Record<string, unknown>;
      expect(mine).toMatchObject({
        voice_enabled: false,
        reason: 'subject_daily_limit',
        voice_calls_today: 3,
      });
      const other = (await (await fetch(`${base}?sid=sid_fixture_browser_0002`)).json()) as Record<
        string,
        unknown
      >;
      expect(other).toMatchObject({ voice_enabled: true, voice_calls_today: 0 });
    } finally {
      await close();
    }
    const capped = await start({ cap: 3 });
    try {
      await seed(capped.h, { id: 'conv_cap', at: new Date(TUE_0900.getTime() - 3_600_000), secs: 240 });
      const r = (await (await fetch(`${capped.base}?sid=${SID}`)).json()) as Record<string, unknown>;
      expect(r).toMatchObject({
        chat_enabled: true,
        voice_enabled: false,
        voice_mode: 'off',
        reason: 'monthly_cap',
      });
      // No totals or cap figures beyond the limits block.
      expect(Object.keys(r).sort()).toEqual([
        'chat_enabled',
        'limits',
        'reason',
        'voice_calls_today',
        'voice_enabled',
        'voice_mode',
      ]);
      expect(JSON.stringify(r)).not.toMatch(/minutes/);
    } finally {
      await capped.close();
    }
  });
});

describe('retention', () => {
  it('privacy:purge deletes web usage rows older than the retention window', async () => {
    const h = await createHarness({ rules: { retentionDays: 30 } });
    await seed(h, { id: 'conv_old', at: new Date(h.clock.now().getTime() - 31 * 86_400_000), secs: 60 });
    await seed(h, { id: 'conv_new', at: new Date(h.clock.now().getTime() - 29 * 86_400_000), secs: 60 });
    const r = await h.services.privacy.purge({ dryRun: false });
    expect(r.analytics).toMatchObject({ webConversationsDeleted: 1 });
    expect(await h.repos.webConversations.get('conv_old')).toBeNull();
    expect(await h.repos.webConversations.get('conv_new')).not.toBeNull();
  });
});

describe('analytics allow-list: web agent events', () => {
  it('accepts the four new events with bounded props only', () => {
    expect(
      sanitizeAnalyticsEvent('handoff_link_sent', { reason: 'quote', source_channel: 'whatsapp' }).ok,
    ).toBe(true);
    expect(
      sanitizeAnalyticsEvent('handoff_link_opened', { reason: 'other', minutes_since_sent: '6h_24h' }).ok,
    ).toBe(true);
    expect(
      sanitizeAnalyticsEvent('web_conversation_started', { channel: 'web_chat', via_handoff: true }).ok,
    ).toBe(true);
    expect(sanitizeAnalyticsEvent('voice_minutes', { minutes: 8.8, over_limit: true }).ok).toBe(true);
    expect(sanitizeAnalyticsEvent('voice_minutes', { minutes: 1.1, over_limit: false }).ok).toBe(true);
  });

  it('rejects extra keys, free text and out-of-range values', () => {
    const bad: Array<[string, unknown]> = [
      ['handoff_link_sent', { reason: 'quote', source_channel: 'whatsapp', token: 'x' }],
      ['handoff_link_sent', { reason: 'quote', source_channel: 'web_chat' }],
      ['handoff_link_opened', { reason: 'quote', minutes_since_sent: 12 }],
      ['web_conversation_started', { channel: 'whatsapp', via_handoff: false }],
      ['web_conversation_started', { channel: 'web_voice', via_handoff: false, lead_id: 'lead_1' }],
      ['voice_minutes', { minutes: 1.25, over_limit: false }],
      ['voice_minutes', { minutes: -1, over_limit: false }],
      ['voice_minutes', { minutes: 601, over_limit: false }],
    ];
    for (const [name, props] of bad)
      expect({ name, ok: sanitizeAnalyticsEvent(name, props).ok }).toEqual({ name, ok: false });
  });
});
