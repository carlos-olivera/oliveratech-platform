import type { Logger } from '../../observability/logger.js';
import type { AnalyticsEvent, AnalyticsSink } from '../../ports/analytics.js';

/** Analytics disabled: no network, no state, no errors. */
export class NoopAnalyticsSink implements AnalyticsSink {
  readonly enabled = false;
  capture(): void {}
  async flush(): Promise<void> {}
  async shutdown(): Promise<void> {}
}

export interface PostHogSinkOptions {
  apiKey: string;
  /** https origin of the PostHog ingestion host, e.g. https://eu.i.posthog.com */
  host: string;
  logger: Logger;
  fetchImpl?: typeof fetch;
  maxQueue?: number;
  batchSize?: number;
  flushIntervalMs?: number;
  timeoutMs?: number;
  maxRetries?: number;
  backoffMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

interface WireEvent {
  event: string;
  distinct_id: string;
  properties: Record<string, unknown>;
  timestamp: string;
}

const unrefSleep = (ms: number) =>
  new Promise<void>((r) => {
    setTimeout(r, ms).unref();
  });

/**
 * PostHog batch adapter over global `fetch` (no SDK). Bounded in-memory queue (oldest dropped), batch
 * flush every few seconds or when a batch fills, request timeout, bounded retries with backoff, then
 * drop. Never throws into callers. Every event carries flags so PostHog creates no person profiles and
 * performs no GeoIP lookup. The API key is never logged.
 */
export class PostHogAnalyticsSink implements AnalyticsSink {
  readonly enabled = true;
  private readonly queue: WireEvent[] = [];
  private readonly url: string;
  private readonly fetchImpl: typeof fetch;
  private readonly opts: Required<Omit<PostHogSinkOptions, 'fetchImpl' | 'logger' | 'apiKey' | 'host'>>;
  private timer: NodeJS.Timeout | null;
  private flushing: Promise<void> | null = null;
  /** Counters for tests/diagnostics (no event content). */
  readonly stats = { sent: 0, dropped: 0, failedBatches: 0 };

  constructor(private readonly cfg: PostHogSinkOptions) {
    this.url = `${cfg.host.replace(/\/+$/, '')}/batch/`;
    this.fetchImpl = cfg.fetchImpl ?? fetch;
    this.opts = {
      maxQueue: cfg.maxQueue ?? 1000,
      batchSize: cfg.batchSize ?? 50,
      flushIntervalMs: cfg.flushIntervalMs ?? 5000,
      timeoutMs: Math.min(cfg.timeoutMs ?? 5000, 5000),
      maxRetries: cfg.maxRetries ?? 3,
      backoffMs: cfg.backoffMs ?? 500,
      sleep: cfg.sleep ?? unrefSleep,
    };
    this.timer = setInterval(() => void this.flush(), this.opts.flushIntervalMs);
    this.timer.unref();
  }

  capture(e: AnalyticsEvent): void {
    try {
      this.queue.push({
        event: e.event,
        distinct_id: e.distinctId,
        properties: {
          ...e.properties,
          $lib: 'oliveratech-platform',
          $process_person_profile: false,
          $geoip_disable: true,
        },
        timestamp: e.timestamp.toISOString(),
      });
      if (this.queue.length > this.opts.maxQueue) {
        const over = this.queue.length - this.opts.maxQueue;
        this.queue.splice(0, over);
        this.stats.dropped += over;
      }
      if (this.queue.length >= this.opts.batchSize) void this.flush();
    } catch {
      this.stats.dropped += 1;
    }
  }

  /** Sends everything queued. Concurrent calls share one flush; never rejects. */
  flush(): Promise<void> {
    if (!this.flushing) {
      this.flushing = this.drain()
        .catch(() => undefined)
        .finally(() => {
          this.flushing = null;
        });
    }
    return this.flushing;
  }

  async shutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.flush();
    // Events captured while the previous flush was running.
    if (this.queue.length > 0) await this.flush();
  }

  private async drain(): Promise<void> {
    while (this.queue.length > 0) {
      const batch = this.queue.splice(0, this.opts.batchSize);
      if (await this.send(batch)) this.stats.sent += batch.length;
      else {
        this.stats.dropped += batch.length;
        this.stats.failedBatches += 1;
        this.cfg.logger.warn('analytics batch dropped', { events: batch.length });
      }
    }
  }

  private async send(batch: WireEvent[]): Promise<boolean> {
    const body = JSON.stringify({ api_key: this.cfg.apiKey, batch });
    for (let attempt = 0; attempt <= this.opts.maxRetries; attempt++) {
      try {
        const res = await this.fetchImpl(this.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
          signal: AbortSignal.timeout(this.opts.timeoutMs),
        });
        if (res.ok) return true;
        // Client errors other than throttling will not succeed on retry.
        if (res.status < 500 && res.status !== 429) return false;
      } catch {
        // network error / timeout: retry
      }
      if (attempt < this.opts.maxRetries) await this.opts.sleep(this.opts.backoffMs * 2 ** attempt);
    }
    return false;
  }
}
