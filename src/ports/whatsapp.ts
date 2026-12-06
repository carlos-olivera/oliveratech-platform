import type { WhatsAppDeliveryStatus } from '../domain/whatsapp.js';

/**
 * WhatsApp Cloud API ports. The adapter (src/adapters/whatsapp/) talks to Meta's Graph API; tests use
 * the fake. Policy decisions (send policy, 24 h window, counters) happen in the application layer.
 */

export interface WhatsAppTemplateMessage {
  /** Template name as approved in WhatsApp Manager. */
  name: string;
  /** Template language code, e.g. `es`. */
  language: string;
  /** Must be `utility`: the adapter refuses anything else (no marketing templates). */
  category: string;
  /** Body parameters {{1}}..{{n}} in order (rendered by code from code-written data). */
  bodyParams: string[];
}

export type WhatsAppSendResult =
  | { ok: true; wamid: string }
  | {
      ok: false;
      /** Meta error code when available (e.g. 131047 = outside the 24 h window); null on network/timeout. */
      errorCode: number | null;
      reason:
        | 'timeout'
        | 'network'
        | 'rejected'
        | 'invalid_response'
        | 'template_not_allowed'
        | 'invalid_recipient';
      retriable: boolean;
    };

export interface WhatsAppClient {
  /** `to`: the customer's WhatsApp id/phone (digits, optional +). Never logged by implementations. */
  sendText(to: string, body: string): Promise<WhatsAppSendResult>;
  sendTemplate(to: string, template: WhatsAppTemplateMessage): Promise<WhatsAppSendResult>;
}

// ---------------------------------------------------------------- inbound (webhook)

export interface WhatsAppInboundMessage {
  wamid: string;
  /** Customer WhatsApp id (digits). PII. */
  waId: string;
  /** Meta message type (text, audio, image, …). */
  type: string;
  /** Text content for text-like types (text, button, interactive); null otherwise. */
  text: string | null;
  /** Customer send time from Meta (`timestamp`). */
  at: Date;
}

export interface WhatsAppStatusUpdate {
  wamid: string;
  status: WhatsAppDeliveryStatus;
  at: Date;
  errorCode: number | null;
  errorTitle: string | null;
  pricingCategory: string | null;
  billable: boolean | null;
}

/** Minimized, normalized content of one webhook delivery (no profile names, media ids or captions). */
export interface WhatsAppBatch {
  phoneNumberId: string;
  messages: WhatsAppInboundMessage[];
  statuses: WhatsAppStatusUpdate[];
}

export type WhatsAppVerification = { ok: true } | { ok: false; reason: string };

export interface WhatsAppWebhookVerifier {
  /** GET handshake: hub.mode=subscribe and constant-time hub.verify_token match. */
  verifySubscription(mode: string | null, token: string | null): boolean;
  /** POST: X-Hub-Signature-256 over the raw body bytes, constant-time. Never skipped. */
  verifySignature(rawBody: Buffer, signatureHeader: string | string[] | undefined): WhatsAppVerification;
  /** Parses a (verified) payload into normalized batches; unknown shapes yield empty batches. */
  parse(payload: unknown): WhatsAppBatch[];
}
