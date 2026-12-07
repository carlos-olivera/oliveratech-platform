import { createHash, createHmac } from 'node:crypto';
import type { Clock } from '../domain/clock.js';
import { type AnalyticsEventName, type AnalyticsProps, sanitizeAnalyticsEvent } from '../domain/analytics.js';
import { type Logger, redactString } from '../observability/logger.js';
import type { AnalyticsSink } from '../ports/analytics.js';

/** distinct_id for events that are not about a person (e.g. KB gaps). */
export const NON_PERSON_DISTINCT_ID = 'srv_platform';

/** `u_` + first 24 hex chars of HMAC-SHA256(key, leadId). Stable per key; unlinkable without it. */
export function pseudonymousId(key: string, leadId: string): string {
  return `u_${createHmac('sha256', key).update(leadId, 'utf8').digest('hex').slice(0, 24)}`;
}

/**
 * Pseudonym for a web visitor that is not (yet) a lead: `s_` + 24 hex of HMAC(key, subject key), where
 * the subject key is itself an HMAC of the opaque browser id. Unlinkable to the lead pseudonym.
 */
export function subjectPseudonymousId(key: string, subjectKey: string): string {
  return `s_${createHmac('sha256', key).update(`subject:${subjectKey}`, 'utf8').digest('hex').slice(0, 24)}`;
}

/** An event computed inside a transaction and emitted only after it committed. */
export interface PendingAnalyticsEvent<N extends AnalyticsEventName = AnalyticsEventName> {
  name: N;
  leadId: string | null;
  props: AnalyticsProps<N>;
}

/**
 * Application-side analytics facade: allow-list sanitization, pseudonymization, then fire-and-forget
 * capture on the sink. `emit` never throws and never awaits I/O, so analytics can never change a
 * business outcome. Disabled (no-op) unless the sink is enabled AND a pseudonym key is configured.
 */
export class AnalyticsEmitter {
  /** Events rejected by the sanitizer or lost to sink errors (counts only, no content). */
  readonly dropped = { schema: 0, pii: 0, unknown_event: 0, sink_error: 0 };

  constructor(
    private readonly sink: AnalyticsSink | null,
    private readonly pseudonymKey: string | null,
    private readonly clock: Clock,
    private readonly logger: Logger,
  ) {}

  get enabled(): boolean {
    return !!this.sink?.enabled && !!this.pseudonymKey;
  }

  /**
   * `opts.subjectKey` pseudonymizes events about an anonymous web visitor when no lead is known;
   * `opts.timestamp` sets the event time (e.g. when the conversation started).
   */
  emit<N extends AnalyticsEventName>(
    name: N,
    leadId: string | null,
    props: AnalyticsProps<N>,
    opts: { subjectKey?: string | null; timestamp?: Date } = {},
  ): void {
    if (!this.enabled || !this.sink || !this.pseudonymKey) return;
    try {
      const r = sanitizeAnalyticsEvent(name, props);
      if (!r.ok) {
        this.dropped[r.reason] += 1;
        this.logger.warn('analytics event rejected by sanitizer', { event: name, reason: r.reason });
        return;
      }
      this.sink.capture({
        event: name,
        distinctId: leadId
          ? pseudonymousId(this.pseudonymKey, leadId)
          : opts.subjectKey
            ? subjectPseudonymousId(this.pseudonymKey, opts.subjectKey)
            : NON_PERSON_DISTINCT_ID,
        properties: r.properties,
        timestamp: opts.timestamp ?? this.clock.now(),
      });
    } catch {
      this.dropped.sink_error += 1;
    }
  }

  emitAll(events: readonly PendingAnalyticsEvent[] | undefined): void {
    for (const e of events ?? []) this.emit(e.name, e.leadId, e.props);
  }

  flush(): Promise<void> {
    return this.sink?.flush().catch(() => undefined) ?? Promise.resolve();
  }

  shutdown(): Promise<void> {
    return this.sink?.shutdown().catch(() => undefined) ?? Promise.resolve();
  }
}

export const disabledAnalytics = (clock: Clock, logger: Logger) =>
  new AnalyticsEmitter(null, null, clock, logger);

// ------------------------------------------------------------------ question normalization

export const REDACTED_QUESTION = '[redacted]';
const MAX_QUESTION = 300;

/** Placeholders used after redaction; they count as "no content" when judging what survived. */
const PLACEHOLDER_RE = /\[(?:REDACTED[A-Z_]*|email|phone|number|url)\]/gi;

const EXTRA_PATTERNS: Array<[RegExp, string]> = [
  [/\b(?:https?:\/\/|www\.)\S+/gi, '[url]'],
  [/\b[a-z0-9.-]+\.(?:com|net|org|bo|io|app|dev|test|example|invalid)(?:\/\S*)?\b/gi, '[url]'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]'],
  [/(?:\+?\d[\s().-]?){7,}/g, '[phone]'],
  // Shorter digit runs (document / NIT / account fragments, codes): any run of 5+ digits.
  [/\d{5,}/g, '[number]'],
];

/**
 * Normalizes customer text before it is stored in the KB-gap list: NFKC, whitespace collapsed, the
 * logger's redaction, then e-mails, phone-like and NIT-like digit runs and URLs/domains stripped,
 * truncated to 300 chars. When (almost) nothing but placeholders survives, only `[redacted]` is kept.
 * The hash is sha256 of the lowercased redacted text, so repeats are merged without the raw text.
 */
export function normalizeQuestion(raw: string): { question: string; hash: string; redacted: boolean } {
  let s = raw.normalize('NFKC').replace(/\s+/g, ' ').trim();
  s = redactString(s);
  for (const [re, repl] of EXTRA_PATTERNS) s = s.replace(re, repl);
  s = s.slice(0, MAX_QUESTION).trim();
  const hash = createHash('sha256').update(s.toLowerCase(), 'utf8').digest('hex');
  const words = s.split(' ').filter(Boolean);
  const placeholders = (s.match(PLACEHOLDER_RE) ?? []).length;
  const letters = (s.replace(PLACEHOLDER_RE, '').match(/\p{L}/gu) ?? []).length;
  if (letters < 3 || placeholders * 2 >= words.length) {
    return { question: REDACTED_QUESTION, hash, redacted: true };
  }
  return { question: s, hash, redacted: placeholders > 0 };
}
