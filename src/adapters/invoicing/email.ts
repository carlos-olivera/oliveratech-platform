import { invoiceRequestEmail, voidRequestEmail } from '../../domain/invoice-request.js';
import type { Logger } from '../../observability/logger.js';
import type { EmailMessage, EmailSender } from '../../ports/accounts.js';
import type {
  InvoicingHealth,
  InvoicingProvider,
  ProviderRequestMessage,
  ProviderVoidMessage,
  SubmitResult,
} from '../../ports/invoicing.js';

/**
 * The invoicing provider reached by e-mail (docs/siat-invoicing.md): plain-text requests sent through
 * the transactional e-mail service (Resend) from INVOICE_PROVIDER_FROM to the fixed, configured
 * INVOICE_PROVIDER_EMAIL — the only outbound address that receives automatic e-mails without board
 * approval (documented exception, docs/threat-model.md). Each e-mail carries our own Message-ID (replies
 * quote it) and an idempotency key, so a retried send is delivered once. Nothing of the content is logged.
 */
export class EmailInvoicingProvider implements InvoicingProvider {
  readonly name = 'email';
  readonly configured = true;

  constructor(
    private readonly opts: {
      sender: EmailSender;
      /** `Name <address>` we send from (and receive replies at). */
      from: string;
      /** The provider's invoicing address. */
      to: string;
      logger: Logger;
    },
  ) {}

  private async send(
    m: Pick<EmailMessage, 'subject' | 'text' | 'attachments'> & { tag?: string },
    messageId: string,
    idempotencyKey: string,
  ): Promise<SubmitResult> {
    const r = await this.opts.sender.send({
      ...m,
      to: this.opts.to,
      from: 'notices',
      fromAddress: this.opts.from,
      replyTo: this.opts.from,
      headers: { 'Message-ID': messageId },
      idempotencyKey,
      tag: m.tag ?? 'invoice_request',
    });
    if (r.ok) return { status: 'submitted', providerMessageId: messageId, outboundEmailId: r.providerId };
    // Network, rate limit, server errors and concurrent idempotent requests: retry with the same key.
    const transient =
      r.reason === 'network' ||
      r.reason === 'http_409' ||
      r.reason === 'http_429' ||
      /^http_5\d\d$/.test(r.reason);
    this.opts.logger.warn('invoice provider e-mail not sent', { reason: r.reason, transient });
    return transient
      ? { status: 'transient_error', reasonCode: r.reason }
      : { status: 'rejected', reasonCode: r.reason };
  }

  submit(m: ProviderRequestMessage): Promise<SubmitResult> {
    const e = invoiceRequestEmail(m.request, { resend: m.kind === 'resend', test: m.kind === 'smoke' });
    return this.send(
      { subject: e.subject, text: e.text, ...(m.kind === 'smoke' ? { tag: 'invoice_smoke_request' } : {}) },
      m.messageId,
      m.idempotencyKey,
    );
  }

  requestVoid(m: ProviderVoidMessage): Promise<SubmitResult> {
    const e = voidRequestEmail(m);
    return this.send(
      {
        subject: e.subject,
        text: e.text,
        attachments: [
          { filename: `factura-${m.reference}.pdf`, contentType: 'application/pdf', content: m.pdf },
        ],
      },
      m.messageId,
      m.idempotencyKey,
    );
  }

  async health(): Promise<InvoicingHealth> {
    return this.opts.sender.configured
      ? { ok: true, detail: 'ok' }
      : { ok: false, detail: 'email_not_configured' };
  }
}
