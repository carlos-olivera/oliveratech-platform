import { createHmac, timingSafeEqual } from 'node:crypto';
import type {
  EmailWebhookHeaders,
  EmailWebhookVerification,
  EmailWebhookVerifier,
} from '../../ports/invoicing.js';

/**
 * Resend webhooks (Svix scheme).
 *
 *  Headers `svix-id`, `svix-timestamp` (unix seconds) and `svix-signature` (space-separated list of
 *  `v1,<base64 HMAC-SHA256>`). Signed content: `${id}.${timestamp}.${rawBody}`; key: the base64-decoded
 *  part after `whsec_` of RESEND_WEBHOOK_SECRET. Verified over the RAW body before any parsing, in
 *  constant time, with a ±5 min timestamp tolerance. Replays inside the window are stopped by persisting
 *  the svix id (unique). No secret → everything is rejected.
 */
export const SVIX_TOLERANCE_SECONDS = 5 * 60;
const SVIX_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;

/** `whsec_<base64>` → key bytes; null when malformed. */
export function svixKey(secret: string): Buffer | null {
  const m = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(secret.trim());
  if (!m) return null;
  const key = Buffer.from(m[1] as string, 'base64');
  return key.length >= 16 ? key : null;
}

export function signSvixPayload(
  secret: string,
  id: string,
  timestamp: number,
  rawBody: Buffer | string,
): string {
  const key = svixKey(secret);
  if (!key) throw new Error('invalid webhook secret');
  return createHmac('sha256', key).update(`${id}.${timestamp}.`).update(rawBody).digest('base64');
}

export class SvixWebhookVerifier implements EmailWebhookVerifier {
  private readonly key: Buffer | null;

  constructor(
    secret: string | null,
    private readonly toleranceSeconds = SVIX_TOLERANCE_SECONDS,
  ) {
    this.key = secret ? svixKey(secret) : null;
  }

  verify(rawBody: Buffer, h: EmailWebhookHeaders, now: Date): EmailWebhookVerification {
    if (!this.key) return { ok: false, reason: 'not_configured' };
    if (!h.id || !h.timestamp || !h.signature) return { ok: false, reason: 'missing_signature' };
    if (!SVIX_ID_RE.test(h.id) || !/^\d{1,12}$/.test(h.timestamp) || h.signature.length > 2000)
      return { ok: false, reason: 'malformed_signature' };
    const ts = Number(h.timestamp);
    if (Math.abs(Math.floor(now.getTime() / 1000) - ts) > this.toleranceSeconds)
      return { ok: false, reason: 'timestamp_out_of_tolerance' };
    const expected = createHmac('sha256', this.key).update(`${h.id}.${ts}.`).update(rawBody).digest();
    for (const part of h.signature.split(' ').slice(0, 10)) {
      const [version, sig] = part.split(',', 2);
      if (version !== 'v1' || !sig) continue;
      const got = Buffer.from(sig, 'base64');
      if (got.length === expected.length && timingSafeEqual(got, expected)) return { ok: true };
    }
    return { ok: false, reason: 'signature_mismatch' };
  }
}
