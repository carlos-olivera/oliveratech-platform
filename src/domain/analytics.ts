import { z } from 'zod';
import { CHANNELS, HANDOFF_REASONS, type Channel } from './model.js';
import { HANDOFF_OPEN_BUCKETS } from './web-agent.js';
import type { OrderState } from './order/state-machine.js';

/**
 * Analytics domain: conversation insights, the KB-gap list, abandonment rules shared by every adapter,
 * and the allow-listed catalogue of events that may leave the service (PostHog). Pure, no I/O.
 */

export const INSIGHT_INTENTS = [
  'pricing',
  'purchase',
  'renewal',
  'transfer',
  'activation',
  'billing_payment',
  'support_howto',
  'terms_policy',
  'complaint',
  'other',
] as const;
export type InsightIntent = (typeof INSIGHT_INTENTS)[number];

export const INSIGHT_OUTCOMES = ['resolved', 'unresolved', 'escalated', 'abandoned'] as const;
export type InsightOutcome = (typeof INSIGHT_OUTCOMES)[number];

export const UNANSWERED_STATUSES = ['open', 'added_to_kb', 'dismissed'] as const;
export type UnansweredStatus = (typeof UNANSWERED_STATUSES)[number];

/** One conversation outcome recorded by an agent. Deliberately no free-text column. */
export interface ConversationInsight {
  id: string;
  threadId: string | null;
  leadId: string;
  channel: Channel;
  locale: string;
  intent: InsightIntent;
  outcome: InsightOutcome;
  kbGap: boolean;
  recordedBy: string;
  recordedAt: Date;
  /** UTC calendar day of `recordedAt` (YYYY-MM-DD): idempotency key part. */
  recordedDay: string;
}

/** A question the KB could not answer. Not linkable to a person (no lead/thread reference). */
export interface UnansweredQuestion {
  id: string;
  questionHash: string;
  /** Redacted, normalized text (≤ 300 chars) or `[redacted]` when nothing meaningful survives. */
  question: string;
  locale: string;
  channel: Channel | null;
  intent: InsightIntent | null;
  status: UnansweredStatus;
  occurrences: number;
  firstSeenAt: Date;
  lastSeenAt: Date;
  bestScore: number | null;
  resolvedBy: string | null;
  resolvedAt: Date | null;
}

export const ABANDONMENT_STAGES = ['quoted_only', 'qr_issued'] as const;
export type AbandonmentStage = (typeof ABANDONMENT_STAGES)[number];

/**
 * Read model row joining a quote with its order, lead and (optional) charge. Every analytics query of
 * both adapters returns these rows; the rules below decide funnel steps and abandonment.
 */
export interface QuoteFactRow {
  quoteId: string;
  orderId: string;
  leadId: string;
  productType: string;
  sku: string;
  quantity: number;
  amountMinor: number;
  currency: string;
  quoteCreatedAt: Date;
  validUntil: Date;
  orderState: OrderState;
  termsAccepted: boolean;
  leadStage: string;
  channel: Channel;
  chargeId: string | null;
  chargeProvider: string | null;
  chargeStatus: string | null;
  chargeExpiresAt: Date | null;
  chargeUpdatedAt: Date | null;
}

/** Order states in which an unpaid, expired quote counts as abandoned by the customer. */
export const ABANDONABLE_ORDER_STATES: readonly OrderState[] = ['quoted', 'charge_issued', 'expired'];
/** Charge statuses meaning a QR was generated and offered. */
export const QR_SHOWN_STATUSES = ['qr_issued', 'paid', 'expired'] as const;

/**
 * Quote abandoned = its validity passed while the order was still waiting for the customer (quoted,
 * charge_issued or expired — never paid, held by the board or cancelled) and no verified payment exists.
 * The Postgres adapter implements the same predicate in SQL; integration tests assert parity.
 */
export function isAbandonedQuote(r: QuoteFactRow, now: Date): boolean {
  return (
    r.validUntil.getTime() < now.getTime() &&
    ABANDONABLE_ORDER_STATES.includes(r.orderState) &&
    r.chargeStatus !== 'paid'
  );
}

export function abandonmentStage(r: QuoteFactRow): AbandonmentStage {
  return r.chargeStatus === 'qr_issued' || r.chargeStatus === 'expired' ? 'qr_issued' : 'quoted_only';
}

/** QR abandoned = a generated QR whose expiry passed unpaid while the order still awaited payment. */
export function isAbandonedCharge(r: QuoteFactRow, now: Date): boolean {
  return (
    (r.chargeStatus === 'qr_issued' || r.chargeStatus === 'expired') &&
    r.chargeExpiresAt !== null &&
    r.chargeExpiresAt.getTime() < now.getTime() &&
    (r.orderState === 'charge_issued' || r.orderState === 'expired')
  );
}

// ------------------------------------------------------------------ outbound event catalogue

const channelProp = z.enum([...CHANNELS, 'unknown']);
const slug = z.string().regex(/^[a-z0-9-]{2,40}$/);
const currency = z.string().regex(/^[A-Z]{3}$/);
const amountMinor = z.number().int().min(0).max(1_000_000_000_000);
const localeProp = z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/);

/** Why an automatic invoice did not get validated (codes only; provider codes never leave the service). */
export const INVOICE_FAILURE_REASONS = [
  'rejected',
  'draft_refused',
  'max_attempts',
  'sla_exceeded',
  'same_day_cutoff',
  'contingency_rejected',
  'contingency_overdue',
] as const;

/**
 * Allow-list: each event has an explicit strict schema of bounded enums, integers, booleans and short
 * slugs. Unknown keys reject the event. Never add ids of people, contact data, names, free text, facts,
 * QR payloads or provider references here.
 */
export const ANALYTICS_EVENT_SCHEMAS = {
  lead_created: z.strictObject({ channel: channelProp }),
  quote_created: z.strictObject({
    product_type: slug,
    sku: slug,
    operation: z.enum(['new', 'renewal']),
    quantity: z.number().int().min(1).max(100_000),
    amount_minor: amountMinor,
    currency,
    channel: channelProp,
    held: z.boolean(),
  }),
  terms_accepted: z.strictObject({ product_type: slug }),
  charge_issued: z.strictObject({ product_type: slug, provider: slug, amount_minor: amountMinor, currency }),
  payment_confirmed: z.strictObject({
    product_type: slug,
    amount_minor: amountMinor,
    currency,
    late: z.boolean(),
    held: z.boolean(),
  }),
  order_active: z.strictObject({ product_type: slug }),
  order_failed: z.strictObject({ product_type: slug }),
  quote_abandoned: z.strictObject({ product_type: slug, stage: z.enum(ABANDONMENT_STAGES) }),
  qr_abandoned: z.strictObject({ product_type: slug, provider: slug }),
  conversation_outcome: z.strictObject({
    intent: z.enum(INSIGHT_INTENTS),
    outcome: z.enum(INSIGHT_OUTCOMES),
    channel: channelProp,
    kb_gap: z.boolean(),
  }),
  kb_gap_detected: z.strictObject({
    intent: z.enum([...INSIGHT_INTENTS, 'unknown']),
    locale: localeProp,
    channel: channelProp,
    source: z.enum(['auto', 'agent']),
  }),
  handoff_link_sent: z.strictObject({
    reason: z.enum(HANDOFF_REASONS),
    source_channel: z.enum(['whatsapp', 'account']),
  }),
  handoff_link_opened: z.strictObject({
    reason: z.enum(HANDOFF_REASONS),
    minutes_since_sent: z.enum(HANDOFF_OPEN_BUCKETS),
  }),
  web_conversation_started: z.strictObject({
    channel: z.enum(['web_voice', 'web_chat']),
    via_handoff: z.boolean(),
  }),
  invoice_issued: z.strictObject({
    product_type: slug,
    emission_type: z.enum(['normal', 'contingency']),
    tax_model: z.enum(['v2_included', 'v3_transparent']),
  }),
  invoice_contingency: z.strictObject({ product_type: slug }),
  invoice_failed: z.strictObject({ product_type: slug, reason: z.enum(INVOICE_FAILURE_REASONS) }),
  voice_minutes: z.strictObject({
    // One decimal, bounded (a call is capped far below 10 h).
    minutes: z
      .number()
      .min(0)
      .max(600)
      .refine((n) => Math.abs(n * 10 - Math.round(n * 10)) < 1e-9, 'one decimal at most'),
    over_limit: z.boolean(),
  }),
} as const;

export type AnalyticsEventName = keyof typeof ANALYTICS_EVENT_SCHEMAS;
export const ANALYTICS_EVENT_NAMES = Object.keys(ANALYTICS_EVENT_SCHEMAS) as AnalyticsEventName[];
export type AnalyticsProps<N extends AnalyticsEventName> = z.infer<(typeof ANALYTICS_EVENT_SCHEMAS)[N]>;
export type AnalyticsValue = string | number | boolean;

/** Final safety net: string values that look like personal data or credentials. */
const PII_PATTERNS: readonly RegExp[] = [
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, // e-mail
  /(?:\d[\s().+-]?){7,}/, // phone / NIT-like: 7+ digits, optionally separated
  /[a-z][a-z0-9+.-]*:\/\/[^\s/@]*:[^\s/@]*@/i, // URL with credentials
  /https?:\/\//i, // any URL
];

export const looksPersonal = (s: string): boolean => PII_PATTERNS.some((re) => re.test(s));

export type SanitizeResult =
  | { ok: true; properties: Record<string, AnalyticsValue> }
  | { ok: false; reason: 'unknown_event' | 'schema' | 'pii' };

/** Validates an event against its allow-list schema, then rejects any personal-looking string value. */
export function sanitizeAnalyticsEvent(name: string, props: unknown): SanitizeResult {
  const schema = (ANALYTICS_EVENT_SCHEMAS as Record<string, z.ZodType>)[name];
  if (!schema) return { ok: false, reason: 'unknown_event' };
  const parsed = schema.safeParse(props);
  if (!parsed.success) return { ok: false, reason: 'schema' };
  const properties = parsed.data as Record<string, AnalyticsValue>;
  for (const v of Object.values(properties)) {
    if (typeof v === 'string' && looksPersonal(v)) return { ok: false, reason: 'pii' };
  }
  return { ok: true, properties };
}
