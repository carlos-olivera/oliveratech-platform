import type { Logger } from '../../observability/logger.js';
import type { EmailMessage, EmailSender, EmailSendResult } from '../../ports/accounts.js';

/**
 * Transactional e-mail through the Resend HTTP API (`POST https://api.resend.com/emails`). The API key
 * comes from RESEND_API_KEY; recipients and bodies are never logged (only the tag and the outcome).
 */
export class ResendEmailSender implements EmailSender {
  readonly configured = true;
  constructor(
    private readonly opts: {
      apiKey: string;
      authFrom: string;
      noticesFrom: string;
      logger: Logger;
      timeoutMs?: number;
      baseUrl?: string;
      fetchImpl?: typeof fetch;
    },
  ) {}

  async send(m: EmailMessage): Promise<EmailSendResult> {
    const f = this.opts.fetchImpl ?? fetch;
    try {
      const res = await f(`${this.opts.baseUrl ?? 'https://api.resend.com'}/emails`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.opts.apiKey}`,
          'content-type': 'application/json',
          ...(m.idempotencyKey ? { 'idempotency-key': m.idempotencyKey } : {}),
        },
        body: JSON.stringify({
          from: m.fromAddress ?? (m.from === 'auth' ? this.opts.authFrom : this.opts.noticesFrom),
          to: [m.to],
          subject: m.subject,
          text: m.text,
          ...(m.replyTo ? { reply_to: m.replyTo } : {}),
          ...(m.headers && Object.keys(m.headers).length ? { headers: m.headers } : {}),
          tags: [{ name: 'category', value: m.tag }],
          ...(m.attachments?.length
            ? {
                attachments: m.attachments.map((a) => ({
                  filename: a.filename,
                  content: a.content.toString('base64'),
                  content_type: a.contentType,
                })),
              }
            : {}),
        }),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 10_000),
      });
      if (!res.ok) {
        this.opts.logger.warn('email send rejected', { tag: m.tag, httpStatus: res.status });
        return { ok: false, reason: `http_${res.status}` };
      }
      const body = (await res.json().catch(() => null)) as { id?: unknown } | null;
      const id = typeof body?.id === 'string' ? body.id.slice(0, 100) : 'unknown';
      return { ok: true, providerId: id };
    } catch (err) {
      this.opts.logger.warn('email send failed', { tag: m.tag, err });
      return { ok: false, reason: 'network' };
    }
  }
}

/** No provider configured: every send fails (callers degrade: login disabled, reminders fail on approval). */
export class UnconfiguredEmailSender implements EmailSender {
  readonly configured = false;
  async send(): Promise<EmailSendResult> {
    return { ok: false, reason: 'email_not_configured' };
  }
}

/** Test double: records messages in memory. */
export class MemoryEmailSender implements EmailSender {
  readonly configured = true;
  readonly sent: EmailMessage[] = [];
  fail = false;
  async send(m: EmailMessage): Promise<EmailSendResult> {
    if (this.fail) return { ok: false, reason: 'fake_failure' };
    this.sent.push(structuredClone(m));
    return { ok: true, providerId: `fake-${this.sent.length}` };
  }
}
