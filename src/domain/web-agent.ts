import { createHash } from 'node:crypto';
import type { OrderState } from './order/state-machine.js';
import { BUSINESS_HOURS, isBoliviaBusinessHours } from './time.js';

/**
 * Web agent (ElevenLabs chat + voice) rules: handoff tokens, voice availability under the monthly cap
 * and the channel-usage alarms. Pure, no I/O.
 */

// ---------------------------------------------------------------- handoff tokens

/** 32 random bytes, base64url without padding = 43 characters. */
export const HANDOFF_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
export const HANDOFF_MAX_LINKS_PER_THREAD_PER_DAY = 5;
/** The one message every invalid / expired / used / revoked token gets (no oracle). */
export const HANDOFF_INVALID_MESSAGE = 'handoff link invalid or expired';

/** sha256 hex of the token; the only form ever stored. */
export function hashHandoffToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export const HANDOFF_OPEN_BUCKETS = ['lt_15m', '15m_1h', '1h_6h', '6h_24h', 'gt_24h'] as const;
export type HandoffOpenBucket = (typeof HANDOFF_OPEN_BUCKETS)[number];

/** Coarse bucket for "minutes between the link being issued and opened" (analytics only). */
export function handoffOpenBucket(minutes: number): HandoffOpenBucket {
  if (minutes < 15) return 'lt_15m';
  if (minutes < 60) return '15m_1h';
  if (minutes < 360) return '1h_6h';
  if (minutes < 1440) return '6h_24h';
  return 'gt_24h';
}

// ---------------------------------------------------------------- public payment status / web resume

/** ElevenLabs conversation id as sent in X-Correlation-Id and accepted by the public cid endpoints. */
export const WEB_CID_RE = /^[A-Za-z0-9_-]{8,64}$/;
/** Orders considered by the public payment status and the web resume token (rolling window). */
export const WEB_RECENT_ORDER_MS = 24 * 3_600_000;
/** Web resume tokens: lifetime and links per lead per rolling 24 h. */
export const WEB_RESUME_TTL_MINUTES = 15;
export const WEB_RESUME_MAX_PER_LEAD_PER_DAY = 10;

export const PUBLIC_PAYMENT_STATUSES = [
  'none',
  'awaiting_payment',
  'paid',
  'active',
  'expired',
  'review',
] as const;
export type PublicPaymentStatus = (typeof PUBLIC_PAYMENT_STATUSES)[number];

/** The whole public payment-status body: nothing else (no ids, amounts, names or e-mails) ever. */
export interface PublicPaymentStatusView {
  status: PublicPaymentStatus;
  domain: string | null;
}
export const NO_PAYMENT_STATUS: PublicPaymentStatusView = { status: 'none', domain: null };

/** States in which a charge was issued at some point (an order in them is a purchase in progress or done). */
const POST_CHARGE_STATES: readonly OrderState[] = [
  'charge_issued',
  'paid',
  'data_confirmed',
  'awaiting_balance',
  'provisioning',
  'active',
  'failed',
  'awaiting_human',
  'expired',
  'cancelled',
];
export function isPostChargeState(state: OrderState): boolean {
  return POST_CHARGE_STATES.includes(state);
}

/**
 * Public status of an order for the website widget. `awaiting_human` depends on whether code verified a
 * payment (`paid`: under review) or a QR is still open (`openQr`: the customer may still pay).
 */
export function publicPaymentStatus(
  state: OrderState,
  held: { paid: boolean; openQr: boolean } = { paid: false, openQr: false },
): PublicPaymentStatus {
  switch (state) {
    case 'charge_issued':
      return 'awaiting_payment';
    case 'paid':
    case 'data_confirmed':
    case 'awaiting_balance':
    case 'provisioning':
      return 'paid';
    case 'active':
      return 'active';
    case 'expired':
    case 'cancelled':
      return 'expired';
    case 'failed':
      return 'review';
    case 'awaiting_human':
      return held.paid ? 'review' : held.openQr ? 'awaiting_payment' : 'none';
    default:
      return 'none';
  }
}

/** Strict hostname (labels of letters, digits and inner hyphens; alphabetic TLD), ≤ 253 chars. */
const PUBLIC_DOMAIN_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** The order's domain fact when it is a plain hostname, else null (never free text). */
export function publicDomainOf(facts: Record<string, unknown>): string | null {
  const d = facts.domain;
  return typeof d === 'string' && PUBLIC_DOMAIN_RE.test(d) ? d : null;
}

// ---------------------------------------------------------------- voice limits

export interface VoiceLimits {
  monthlyCapMinutes: number;
  maxCallSeconds: number;
  warnAtSeconds: number;
  chatMaxSessionSeconds: number;
  voiceInactivitySeconds: number;
  chatInactivitySeconds: number;
  callsPerSubjectPerDay: number;
  forceOff: boolean;
}

export const DEFAULT_VOICE_LIMITS: VoiceLimits = {
  monthlyCapMinutes: 120,
  maxCallSeconds: 480,
  warnAtSeconds: 420,
  chatMaxSessionSeconds: 1200,
  voiceInactivitySeconds: 45,
  chatInactivitySeconds: 900,
  callsPerSubjectPerDay: 3,
  forceOff: false,
};

/** Share of the monthly cap from which voice is limited to business hours, and switched off. */
export const VOICE_BUSINESS_HOURS_FROM = 0.8;
export const VOICE_OFF_FROM = 1;

export type VoiceMode = 'normal' | 'business_hours' | 'off';
export type VoiceReason =
  'ok' | 'monthly_cap' | 'outside_business_hours' | 'subject_daily_limit' | 'forced_off';

export interface VoiceAvailability {
  voice_enabled: boolean;
  voice_mode: VoiceMode;
  reason: VoiceReason;
}

/** Fraction of the cap used; ≥ 1 means exhausted. A cap of 0 counts as exhausted (voice off). */
export function capShare(monthMinutes: number, capMinutes: number): number {
  if (capMinutes <= 0) return monthMinutes > 0 ? Infinity : 1;
  return monthMinutes / capMinutes;
}

export function voiceModeFor(monthMinutes: number, capMinutes: number, forceOff = false): VoiceMode {
  if (forceOff) return 'off';
  const share = capShare(monthMinutes, capMinutes);
  if (share >= VOICE_OFF_FROM) return 'off';
  if (share >= VOICE_BUSINESS_HOURS_FROM) return 'business_hours';
  return 'normal';
}

/**
 * Whether a voice call may start now. Chat is never limited here.
 *  - kill switch → off (`forced_off`);
 *  - ≥ 100 % of the monthly cap → off until next month (`monthly_cap`);
 *  - ≥ 80 % → business hours only (Mon–Fri 09:00–18:00 La Paz), else `outside_business_hours`;
 *  - the subject already made `callsPerSubjectPerDay` calls today (La Paz day) → `subject_daily_limit`.
 */
export function voiceAvailability(
  now: Date,
  monthMinutes: number,
  capMinutes: number,
  subjectCallsToday: number,
  cfg: Pick<VoiceLimits, 'callsPerSubjectPerDay' | 'forceOff'> & {
    businessHours?: { startHour: number; endHour: number };
  },
): VoiceAvailability {
  if (cfg.forceOff) return { voice_enabled: false, voice_mode: 'off', reason: 'forced_off' };
  const mode = voiceModeFor(monthMinutes, capMinutes);
  if (mode === 'off') return { voice_enabled: false, voice_mode: 'off', reason: 'monthly_cap' };
  if (mode === 'business_hours' && !isBoliviaBusinessHours(now, cfg.businessHours ?? BUSINESS_HOURS)) {
    return { voice_enabled: false, voice_mode: mode, reason: 'outside_business_hours' };
  }
  if (subjectCallsToday >= cfg.callsPerSubjectPerDay) {
    return { voice_enabled: false, voice_mode: mode, reason: 'subject_daily_limit' };
  }
  return { voice_enabled: true, voice_mode: mode, reason: 'ok' };
}

// ---------------------------------------------------------------- channel-usage alarms

export type AlarmLevel = 'info' | 'warn' | 'critical';
export type AlarmCode =
  | 'voice_cap_50'
  | 'voice_cap_80'
  | 'voice_cap_100'
  | 'voice_daily_spike'
  | 'elevenlabs_credits_low'
  | 'whatsapp_free_tier_80'
  | 'whatsapp_marketing_unapproved';

export interface ChannelAlarm {
  code: AlarmCode;
  level: AlarmLevel;
  message_es: string;
}

export const SPIKE_FACTOR = 3;
export const SPIKE_MIN_HISTORY_DAYS = 7;
export const SPIKE_MIN_TODAY_MINUTES = 10;
export const CREDITS_LOW_BELOW = 0.2;

export interface AlarmInput {
  voiceMinutesMonth: number;
  voiceCapMinutes: number;
  /** Minutes on the reference day ("today"). */
  todayMinutes: number;
  /** Average minutes per day over the previous days with history (excluding today). */
  dailyAvgMinutes: number;
  /** Number of previous days that count as history. */
  historyDays: number;
  /** 0–1, or null when unknown. */
  elevenlabsRemainingPct: number | null;
  whatsappServiceSent: number;
  whatsappWarnAt: number;
  marketingSentUnapproved: number;
}

const fmt = (n: number) => (Math.round(n * 10) / 10).toString();

/** Alarms for the CEO digest (computed by code; relayed by the daily orchestrator, never to customers). */
export function computeChannelAlarms(i: AlarmInput): ChannelAlarm[] {
  const out: ChannelAlarm[] = [];
  const share = capShare(i.voiceMinutesMonth, i.voiceCapMinutes);
  const used = `${fmt(i.voiceMinutesMonth)} de ${i.voiceCapMinutes} min`;
  if (share >= 1) {
    out.push({
      code: 'voice_cap_100',
      level: 'critical',
      message_es: `Voz web al 100 % del tope mensual (${used}): la voz queda apagada hasta el próximo mes; el chat sigue activo.`,
    });
  } else if (share >= 0.8) {
    out.push({
      code: 'voice_cap_80',
      level: 'warn',
      message_es: `Voz web al 80 % del tope mensual (${used}): la voz solo atiende en horario hábil (lun–vie 09:00–18:00, hora de Bolivia).`,
    });
  } else if (share >= 0.5) {
    out.push({
      code: 'voice_cap_50',
      level: 'info',
      message_es: `Voz web al 50 % del tope mensual (${used}).`,
    });
  }
  if (
    i.historyDays >= SPIKE_MIN_HISTORY_DAYS &&
    i.todayMinutes >= SPIKE_MIN_TODAY_MINUTES &&
    i.todayMinutes > SPIKE_FACTOR * i.dailyAvgMinutes
  ) {
    out.push({
      code: 'voice_daily_spike',
      level: 'warn',
      message_es: `Pico de voz hoy: ${fmt(i.todayMinutes)} min, más de ${SPIKE_FACTOR} veces el promedio diario (${fmt(i.dailyAvgMinutes)} min).`,
    });
  }
  if (i.elevenlabsRemainingPct !== null && i.elevenlabsRemainingPct < CREDITS_LOW_BELOW) {
    out.push({
      code: 'elevenlabs_credits_low',
      level: 'critical',
      message_es: `Créditos de ElevenLabs bajo el 20 % (quedan ${Math.round(i.elevenlabsRemainingPct * 100)} %): someter a votación del directorio.`,
    });
  }
  if (i.whatsappServiceSent >= i.whatsappWarnAt) {
    out.push({
      code: 'whatsapp_free_tier_80',
      level: 'warn',
      message_es: `WhatsApp: ${i.whatsappServiceSent} mensajes de servicio este mes (aviso desde ${i.whatsappWarnAt}).`,
    });
  }
  if (i.marketingSentUnapproved > 0) {
    out.push({
      code: 'whatsapp_marketing_unapproved',
      level: 'critical',
      message_es: `Se enviaron ${i.marketingSentUnapproved} mensajes de categoría marketing sin aprobación del directorio: revisar de inmediato.`,
    });
  }
  return out;
}
