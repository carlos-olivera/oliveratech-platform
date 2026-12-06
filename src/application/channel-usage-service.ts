import { DomainError } from '../domain/errors.js';
import {
  addBoliviaDays,
  boliviaDay,
  boliviaDayRange,
  boliviaMonth,
  boliviaMonthRange,
  boliviaParts,
} from '../domain/time.js';
import { CREDITS_LOW_BELOW, computeChannelAlarms, voiceModeFor } from '../domain/web-agent.js';
import { type AppContext, webSettingsOf } from './context.js';

const DAILY_WINDOW_DAYS = 30;
const MAX_SUBJECT_ROWS = 50_000;
/** WhatsApp defaults when the channel is not configured (Meta's free service tier and our warning). */
const WA_DEFAULT_FREE = 1000;
const WA_DEFAULT_WARN = 800;

const r1 = (n: number) => Math.round(n * 10) / 10;
const r3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * Channel usage for the CEO / finance / QA (read-only): web voice minutes against the monthly cap,
 * chat conversations, handoff deflection, WhatsApp free-tier usage, ElevenLabs credits and the alarms
 * the daily orchestrator relays to the CEO digest. Months and days are America/La_Paz.
 */
export class ChannelUsageService {
  constructor(private readonly ctx: AppContext) {}

  async credits(): Promise<{ status: 'unknown' | 'ok' | 'low'; remaining_pct: number | null }> {
    const account = webSettingsOf(this.ctx).elevenlabs.account;
    if (!account) return { status: 'unknown', remaining_pct: null };
    try {
      const s = await account.subscription();
      if (!s || !(s.characterLimit > 0)) return { status: 'unknown', remaining_pct: null };
      const remaining = Math.min(1, Math.max(0, 1 - s.characterCount / s.characterLimit));
      return { status: remaining < CREDITS_LOW_BELOW ? 'low' : 'ok', remaining_pct: r3(remaining) };
    } catch {
      return { status: 'unknown', remaining_pct: null };
    }
  }

  async report(monthArg?: string | null) {
    const { repos, clock } = this.ctx;
    const settings = webSettingsOf(this.ctx);
    const voice = settings.voice;
    const now = clock.now();
    const current = boliviaMonth(now);
    const month = monthArg ?? current;
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month))
      throw new DomainError('invalid_input', 'month must be YYYY-MM');
    const monthRange = boliviaMonthRange(month);
    // Reference day: today for the current month, otherwise the month's last day.
    const refDay = month === current ? boliviaDay(now) : boliviaDay(new Date(monthRange.to.getTime() - 1));
    const firstWindowDay = addBoliviaDays(refDay, -(DAILY_WINDOW_DAYS - 1));
    const windowRange = { from: boliviaDayRange(firstWindowDay).from, to: boliviaDayRange(refDay).to };
    const usage = await repos.webConversations.usageByDay(
      new Date(Math.min(monthRange.from.getTime(), windowRange.from.getTime())),
      new Date(Math.max(monthRange.to.getTime(), windowRange.to.getTime())),
    );
    const inMonth = (day: string) => day.slice(0, 7) === month;
    const voiceDays = usage.filter((u) => u.channel === 'web_voice');
    const voiceSecondsMonth = voiceDays.filter((u) => inMonth(u.day)).reduce((s, u) => s + u.seconds, 0);
    const minutesMonth = r1(voiceSecondsMonth / 60);
    const minutesByDay = new Map(voiceDays.map((u) => [u.day, u.seconds / 60]));
    const daily = Array.from({ length: DAILY_WINDOW_DAYS }, (_, i) => {
      const day = addBoliviaDays(firstWindowDay, i);
      return { day, minutes: r1(minutesByDay.get(day) ?? 0) };
    });
    // History = previous days of the window since the first voice conversation ever recorded.
    const first = await repos.webConversations.firstStartedAt('web_voice');
    const firstDay = first ? boliviaDay(first) : null;
    const previous = daily.filter((d) => d.day < refDay && firstDay !== null && d.day >= firstDay);
    const historyDays = previous.length;
    const dailyAvg = historyDays
      ? previous.reduce((s, d) => s + (minutesByDay.get(d.day) ?? 0), 0) / historyDays
      : 0;
    const todayMinutes = minutesByDay.get(refDay) ?? 0;

    const refRows = await repos.webConversations.list({
      ...boliviaDayRange(refDay),
      limit: MAX_SUBJECT_ROWS,
    });
    const perSubject = new Map<string, number>();
    for (const c of refRows) {
      if (c.channel !== 'web_voice' || !c.subjectKey) continue;
      perSubject.set(c.subjectKey, (perSubject.get(c.subjectKey) ?? 0) + 1);
    }
    const subjectsAtLimit = [...perSubject.values()].filter((n) => n >= voice.callsPerSubjectPerDay).length;

    const sent = await repos.handoffs.countCreated(monthRange.from, monthRange.to);
    const opened = await repos.handoffs.countConsumed(monthRange.from, monthRange.to);

    const waSettings = this.ctx.whatsapp?.settings;
    const waUsage = await repos.whatsappUsage.get(month);
    const marketingUnapproved =
      (await repos.outbox.countMarketingSentWithoutBoard(monthRange.from, monthRange.to)) +
      (await repos.whatsappMessages.countBilledAsMarketing(monthRange.from, monthRange.to));
    const whatsapp = {
      channel_enabled: !!this.ctx.whatsapp,
      service_sent: waUsage?.serviceSent ?? 0,
      free_service_monthly: waSettings?.freeServiceMonthly ?? WA_DEFAULT_FREE,
      warn_at: waSettings?.freeServiceWarnAt ?? WA_DEFAULT_WARN,
      marketing_sent_unapproved: marketingUnapproved,
    };
    const credits = await this.credits();

    const alarms = computeChannelAlarms({
      voiceMinutesMonth: voiceSecondsMonth / 60,
      voiceCapMinutes: voice.monthlyCapMinutes,
      todayMinutes,
      dailyAvgMinutes: dailyAvg,
      historyDays,
      elevenlabsRemainingPct: credits.remaining_pct,
      whatsappServiceSent: whatsapp.service_sent,
      whatsappWarnAt: whatsapp.warn_at,
      marketingSentUnapproved: marketingUnapproved,
    });

    // Last 7 La Paz days up to the reference day (the Monday CEO report uses this block).
    const weekFrom = addBoliviaDays(refDay, -6);
    const week = usage.filter((u) => u.day >= weekFrom && u.day <= refDay);
    const weekRange = { from: boliviaDayRange(weekFrom).from, to: boliviaDayRange(refDay).to };
    const sum = (ch: string, k: 'seconds' | 'conversations') =>
      week.filter((u) => u.channel === ch).reduce((s, u) => s + u[k], 0);

    return {
      month,
      reference_day: refDay,
      voice: {
        minutes_month: minutesMonth,
        cap_minutes: voice.monthlyCapMinutes,
        pct: voice.monthlyCapMinutes > 0 ? r3(voiceSecondsMonth / 60 / voice.monthlyCapMinutes) : null,
        mode: voiceModeFor(voiceSecondsMonth / 60, voice.monthlyCapMinutes, voice.forceOff),
        forced_off: voice.forceOff,
        calls_month: voiceDays.filter((u) => inMonth(u.day)).reduce((s, u) => s + u.conversations, 0),
        chat_conversations_month: usage
          .filter((u) => u.channel === 'web_chat' && inMonth(u.day))
          .reduce((s, u) => s + u.conversations, 0),
        daily,
        daily_avg_minutes: r1(dailyAvg),
        history_days: historyDays,
        today_minutes: r1(todayMinutes),
        subjects_over_daily_limit_today: subjectsAtLimit,
      },
      handoff: {
        links_sent: sent,
        links_opened: opened,
        deflection_rate: sent > 0 ? r3(opened / sent) : null,
      },
      whatsapp,
      elevenlabs_credits: credits,
      alarms,
      weekly_report_due: month === current && boliviaParts(now).weekday === 1,
      last_7_days: {
        from_day: weekFrom,
        to_day: refDay,
        voice_minutes: r1(sum('web_voice', 'seconds') / 60),
        conversations_by_channel: {
          web_voice: sum('web_voice', 'conversations'),
          web_chat: sum('web_chat', 'conversations'),
          whatsapp: await repos.whatsappMessages.countInboundThreads(weekRange.from, weekRange.to),
        },
        handoffs_sent: await repos.handoffs.countCreated(weekRange.from, weekRange.to),
        handoffs_opened: await repos.handoffs.countConsumed(weekRange.from, weekRange.to),
        elevenlabs_credits_status: credits.status,
      },
    };
  }
}
