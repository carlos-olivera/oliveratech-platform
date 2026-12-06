import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { WHATSAPP_DELIVERY_STATUSES, type WhatsAppDeliveryStatus } from '../../domain/whatsapp.js';
import type {
  WhatsAppBatch,
  WhatsAppInboundMessage,
  WhatsAppStatusUpdate,
  WhatsAppVerification,
  WhatsAppWebhookVerifier,
} from '../../ports/whatsapp.js';

/**
 * Meta WhatsApp Cloud API webhook verification and parsing.
 *
 *  GET  ?hub.mode=subscribe&hub.verify_token=…&hub.challenge=… → echo the challenge if the token matches.
 *  POST X-Hub-Signature-256: `sha256=<hex HMAC-SHA256(app secret, raw body bytes)>`.
 *
 * Comparisons are constant time. A missing secret/token rejects everything (fail closed).
 */
export const WHATSAPP_SIGNATURE_HEADER = 'x-hub-signature-256';

const SIG_RE = /^sha256=([0-9a-f]{64})$/;
const WAMID_RE = /^[A-Za-z0-9._=+/:-]{8,200}$/;
const WA_ID_RE = /^\d{6,20}$/;
const PHONE_NUMBER_ID_RE = /^\d{5,30}$/;
/** Inbound text is stored as conversation data; bound it. */
export const MAX_INBOUND_TEXT = 4000;

export function signWhatsAppPayload(appSecret: string, rawBody: Buffer | string): string {
  return `sha256=${createHmac('sha256', appSecret).update(rawBody).digest('hex')}`;
}

/** Constant-time string equality that does not leak length (both sides hashed first). */
export function constantTimeEquals(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a, 'utf8').digest();
  const hb = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(ha, hb) && a.length === b.length;
}

const obj = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown, max = 200): string | null =>
  typeof v === 'string' && v.length > 0 && v.length <= max ? v : null;

function unixSeconds(v: unknown): Date | null {
  const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v : '';
  if (!/^\d{9,11}$/.test(s)) return null;
  return new Date(Number(s) * 1000);
}

function textOf(m: Record<string, unknown>, type: string): string | null {
  let t: string | null = null;
  if (type === 'text') t = str(obj(m.text)?.body, 65_536);
  else if (type === 'button') t = str(obj(m.button)?.text, 1000);
  else if (type === 'interactive') {
    const i = obj(m.interactive);
    t = str(obj(i?.button_reply)?.title, 1000) ?? str(obj(i?.list_reply)?.title, 1000);
  }
  return t ? t.slice(0, MAX_INBOUND_TEXT) : null;
}

function parseMessage(m: unknown): WhatsAppInboundMessage | null {
  const o = obj(m);
  if (!o) return null;
  const wamid = str(o.id);
  const waId = str(o.from, 20);
  const type = str(o.type, 40);
  const at = unixSeconds(o.timestamp);
  if (!wamid || !WAMID_RE.test(wamid) || !waId || !WA_ID_RE.test(waId) || !type || !at) return null;
  const safeType = /^[a-z_]{1,40}$/.test(type) ? type : 'unknown';
  // Captions, media ids, locations and shared contacts are deliberately not kept.
  return { wamid, waId, type: safeType, text: textOf(o, safeType), at };
}

function parseStatus(s: unknown): WhatsAppStatusUpdate | null {
  const o = obj(s);
  if (!o) return null;
  const wamid = str(o.id);
  const status = str(o.status, 20);
  const at = unixSeconds(o.timestamp);
  if (!wamid || !WAMID_RE.test(wamid) || !at) return null;
  if (!status || !(WHATSAPP_DELIVERY_STATUSES as readonly string[]).includes(status) || status === 'accepted')
    return null;
  const err = obj(arr(o.errors)[0]);
  const code = err && typeof err.code === 'number' && Number.isSafeInteger(err.code) ? err.code : null;
  const pricing = obj(o.pricing);
  return {
    wamid,
    status: status as WhatsAppDeliveryStatus,
    at,
    errorCode: code,
    // Meta's error title is a generic description (no customer data); bounded.
    errorTitle: err ? (str(err.title, 120) ?? null) : null,
    pricingCategory: str(pricing?.category, 40),
    billable: typeof pricing?.billable === 'boolean' ? pricing.billable : null,
  };
}

export class MetaWhatsAppWebhookVerifier implements WhatsAppWebhookVerifier {
  constructor(private readonly opts: { appSecret: string | null; verifyToken: string | null }) {}

  verifySubscription(mode: string | null, token: string | null): boolean {
    if (!this.opts.verifyToken || mode !== 'subscribe' || !token) return false;
    return constantTimeEquals(token, this.opts.verifyToken);
  }

  verifySignature(rawBody: Buffer, header: string | string[] | undefined): WhatsAppVerification {
    if (!this.opts.appSecret) return { ok: false, reason: 'not_configured' };
    if (header === undefined) return { ok: false, reason: 'missing_signature' };
    if (Array.isArray(header) || !SIG_RE.test(header.trim().toLowerCase()))
      return { ok: false, reason: 'malformed_signature' };
    const expected = Buffer.from(signWhatsAppPayload(this.opts.appSecret, rawBody), 'utf8');
    const got = Buffer.from(header.trim().toLowerCase(), 'utf8');
    if (got.length !== expected.length || !timingSafeEqual(got, expected))
      return { ok: false, reason: 'signature_mismatch' };
    return { ok: true };
  }

  parse(payload: unknown): WhatsAppBatch[] {
    const root = obj(payload);
    if (!root || root.object !== 'whatsapp_business_account') return [];
    const out: WhatsAppBatch[] = [];
    for (const entry of arr(root.entry).slice(0, 100)) {
      for (const change of arr(obj(entry)?.changes).slice(0, 100)) {
        const c = obj(change);
        if (!c || c.field !== 'messages') continue;
        const value = obj(c.value);
        const phoneNumberId = str(obj(value?.metadata)?.phone_number_id, 30);
        if (!value || !phoneNumberId || !PHONE_NUMBER_ID_RE.test(phoneNumberId)) continue;
        out.push({
          phoneNumberId,
          messages: arr(value.messages)
            .slice(0, 1000)
            .map(parseMessage)
            .filter((m): m is WhatsAppInboundMessage => m !== null),
          statuses: arr(value.statuses)
            .slice(0, 1000)
            .map(parseStatus)
            .filter((s): s is WhatsAppStatusUpdate => s !== null),
        });
      }
    }
    return out;
  }
}
