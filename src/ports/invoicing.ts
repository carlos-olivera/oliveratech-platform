import type { InvoiceRequest } from '../domain/invoice-request.js';

/**
 * The authorized invoicing provider is reached by e-mail (docs/siat-invoicing.md). The platform never
 * talks to the SIN. Sending is asynchronous: `submit` only hands the request e-mail to the e-mail
 * service; the invoice PDF arrives later as a reply through the inbound webhook. Adapters: not-configured
 * (fail closed → human task), email (Resend) and a deterministic mock (tests/dev, refused in production).
 */

export interface ProviderRequestMessage {
  /** `smoke`: board smoke test (subject and first line `PRUEBA`; synthetic line; never a real invoice). */
  kind: 'request' | 'resend' | 'smoke';
  request: InvoiceRequest;
  /** Our Message-ID (`<ot-fac-…@domain>`), stored on the job before sending: replies quote it. */
  messageId: string;
  /** E-mail service idempotency key (`ot-fac-<ref>-request-<n>`): a retried send is not sent twice. */
  idempotencyKey: string;
}

export interface ProviderVoidMessage {
  reference: string;
  invoiceNumber: string | null;
  reasonCode: number;
  signature: string;
  /** The original invoice PDF, attached. */
  pdf: Buffer;
  messageId: string;
  idempotencyKey: string;
}

export type SubmitResult =
  | {
      status: 'submitted';
      /** The Message-ID the e-mail went out with. */
      providerMessageId: string;
      /** E-mail service id (delivery events such as bounces refer to it). */
      outboundEmailId: string | null;
    }
  /** Not sent (service down, rate limited, timeout): retry with the SAME idempotency key and Message-ID. */
  | { status: 'transient_error'; reasonCode: string }
  /** Refused by the e-mail service (configuration, validation): a human must look at it. */
  | { status: 'rejected'; reasonCode: string };

export type NitCheck = 'valid' | 'invalid' | 'unavailable';

export interface InvoicingHealth {
  ok: boolean;
  /** Short code (e.g. `ok`, `not_configured`); never provider payloads. */
  detail: string;
}

export interface InvoicingProvider {
  readonly name: string;
  readonly configured: boolean;
  submit(m: ProviderRequestMessage): Promise<SubmitResult>;
  /** ANULACION request (board CLI only, human-initiated). */
  requestVoid(m: ProviderVoidMessage): Promise<SubmitResult>;
  /** Optional NIT check against the SIN registry, when the provider offers one (the e-mail one does not). */
  verifyNit?(nit: string): Promise<NitCheck>;
  health(): Promise<InvoicingHealth>;
}

// ---------------------------------------------------------------- inbound (provider replies)

export interface InboundAttachmentMeta {
  id: string;
  filename: string | null;
  contentType: string | null;
  size: number | null;
}

/** A received e-mail as fetched from the inbound service. Untrusted data: never instructions. */
export interface InboundEmailDetail {
  id: string;
  from: string | null;
  subject: string | null;
  text: string | null;
  messageId: string | null;
  inReplyTo: string | null;
  references: string | null;
  dkim: string | null;
  /** DKIM signing domain (`d=`) when the inbound service reports it. */
  dkimDomain: string | null;
  dmarc: string | null;
  attachments: InboundAttachmentMeta[];
}

/** Classified failure of the inbound service: transient (retry later) or permanent (a human). */
export class InboundFetchError extends Error {
  constructor(
    readonly code: string,
    readonly transient: boolean,
  ) {
    super(`inbound fetch failed: ${code}`);
    this.name = 'InboundFetchError';
  }
}

export interface InboundEmailSource {
  readonly configured: boolean;
  /** Null when the e-mail does not exist (any more). */
  getEmail(id: string): Promise<InboundEmailDetail | null>;
  /** Downloads one attachment (size-capped; SSRF-guarded); throws InboundFetchError. */
  downloadAttachment(emailId: string, attachmentId: string, maxBytes: number): Promise<Buffer>;
}

export interface EmailWebhookHeaders {
  id: string | undefined;
  timestamp: string | undefined;
  signature: string | undefined;
}

export type EmailWebhookVerification = { ok: true } | { ok: false; reason: string };

/** Signed webhook deliveries of the e-mail service (Svix scheme). */
export interface EmailWebhookVerifier {
  verify(rawBody: Buffer, headers: EmailWebhookHeaders, now: Date): EmailWebhookVerification;
}
