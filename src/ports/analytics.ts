import type { AnalyticsEventName, AnalyticsValue } from '../domain/analytics.js';

/** An already sanitized, pseudonymized product-analytics event. */
export interface AnalyticsEvent {
  event: AnalyticsEventName;
  /** `u_<hmac>` (lead) or `s_<hmac>` (web visitor) pseudonym, or a fixed non-person id; never a lead id or contact data. */
  distinctId: string;
  properties: Record<string, AnalyticsValue>;
  timestamp: Date;
}

/**
 * Outbound analytics port (e.g. PostHog). Implementations must never throw into callers and never
 * block: `capture` enqueues, delivery happens in the background.
 */
export interface AnalyticsSink {
  readonly enabled: boolean;
  capture(event: AnalyticsEvent): void;
  flush(): Promise<void>;
  /** Stops timers and makes a final bounded flush (graceful shutdown). */
  shutdown(): Promise<void>;
}
