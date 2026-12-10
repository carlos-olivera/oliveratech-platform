import {
  FINANCE_DELIVERY_HEADER,
  FINANCE_EVENT_HEADER,
  FINANCE_SIGNATURE_HEADER,
  type FinanceWebhookEvent,
  type FinanceWebhookPayload,
  financeSignatureHeader,
} from '../../domain/rc-balance.js';
import type { Logger } from '../../observability/logger.js';
import type { FinanceWebhookSender } from '../../ports/reseller-provider.js';

/**
 * POSTs signed JSON to the finance agent (OT_GROKBOT_FINANCE_WEBHOOK_URL). Signature:
 * `X-OT-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "<t>.<rawBody>">`. Timeout 5 s, at most one retry
 * (network error, 5xx or 429). The outcome is logged by delivery id only (no URL, secret or body).
 */
export class HttpFinanceWebhookSender implements FinanceWebhookSender {
  constructor(
    private readonly opts: {
      url: string;
      secret: string;
      logger: Logger;
      now?: () => Date;
      timeoutMs?: number;
      retryDelayMs?: number;
      fetchImpl?: typeof fetch;
    },
  ) {}

  async send(event: FinanceWebhookEvent, payload: FinanceWebhookPayload) {
    const f = this.opts.fetchImpl ?? fetch;
    const raw = JSON.stringify(payload);
    const deliveryId = payload.delivery_id;
    let status = 'not_sent';
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, this.opts.retryDelayMs ?? 1000));
      const t = Math.floor((this.opts.now?.() ?? new Date()).getTime() / 1000);
      let retry: boolean;
      try {
        const res = await f(this.opts.url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            [FINANCE_SIGNATURE_HEADER]: financeSignatureHeader(this.opts.secret, t, raw),
            [FINANCE_EVENT_HEADER]: event,
            [FINANCE_DELIVERY_HEADER]: deliveryId,
          },
          body: raw,
          signal: AbortSignal.timeout(this.opts.timeoutMs ?? 5000),
        });
        status = `http_${res.status}`;
        if (res.ok) {
          this.opts.logger.info('finance webhook delivered', { deliveryId, event, outcome: status, attempt });
          return { ok: true, deliveryId, status };
        }
        retry = res.status >= 500 || res.status === 429;
      } catch (err) {
        status = 'network';
        retry = true;
        this.opts.logger.warn('finance webhook attempt failed', {
          deliveryId,
          event,
          attempt,
          errorName: err instanceof Error ? err.name : 'unknown',
        });
      }
      if (!retry) break;
    }
    this.opts.logger.warn('finance webhook not delivered', { deliveryId, event, outcome: status });
    return { ok: false, deliveryId, status };
  }
}

/** Test double: records deliveries (raw body and headers exactly as an HTTP sender would sign them). */
export class RecordingFinanceWebhookSender implements FinanceWebhookSender {
  readonly sent: Array<{ event: FinanceWebhookEvent; payload: FinanceWebhookPayload }> = [];
  async send(event: FinanceWebhookEvent, payload: FinanceWebhookPayload) {
    this.sent.push({ event, payload: structuredClone(payload) });
    return { ok: true, deliveryId: payload.delivery_id, status: 'recorded' };
  }
}
