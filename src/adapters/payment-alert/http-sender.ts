import type { Logger } from '../../observability/logger.js';
import type { PaymentAlertPayload, PaymentAlertSender } from '../../ports/payment-alert.js';

/**
 * POSTs the owner payment alert (OT_PAYMENT_ALERT_WEBHOOK_URL) with `Authorization: Bearer <token>`.
 * One attempt, 3 s timeout, no retries. The outcome is logged by order and charge id only (never the URL,
 * token or body: the body carries customer data).
 */
export class HttpPaymentAlertSender implements PaymentAlertSender {
  constructor(
    private readonly opts: {
      url: string;
      token: string;
      logger: Logger;
      timeoutMs?: number;
      fetchImpl?: typeof fetch;
    },
  ) {}

  async send(payload: PaymentAlertPayload) {
    const ids = { orderId: payload.order_id, chargeId: payload.charge_id };
    try {
      const res = await (this.opts.fetchImpl ?? fetch)(this.opts.url, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.opts.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 3000),
      });
      const status = `http_${res.status}`;
      // The response body is never read (nor logged); release it.
      await res.body?.cancel().catch(() => undefined);
      if (res.ok) {
        this.opts.logger.info('payment alert delivered', { ...ids, outcome: status });
        return { ok: true, status };
      }
      this.opts.logger.warn('payment alert not delivered', { ...ids, outcome: status });
      return { ok: false, status };
    } catch (err) {
      const errorName = err instanceof Error ? err.name : 'unknown';
      this.opts.logger.warn('payment alert not delivered', { ...ids, outcome: 'network', errorName });
      return { ok: false, status: 'network' };
    }
  }
}

/** Test double: records the payloads it was given. */
export class RecordingPaymentAlertSender implements PaymentAlertSender {
  readonly sent: PaymentAlertPayload[] = [];
  async send(payload: PaymentAlertPayload) {
    this.sent.push(structuredClone(payload));
    return { ok: true, status: 'recorded' };
  }
}
