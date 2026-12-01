import { createHmac, timingSafeEqual } from 'node:crypto';
import { decimalToMinor } from '../../../domain/money.js';
import type {
  EventChargeData,
  EventSettlementData,
  NormalizedEventData,
  PaymentEventVerifier,
  VerificationResult,
  WebhookRequest,
} from '../../../ports/payments.js';

/**
 * Kaia Pay webhook verification — contract: provisional (2026-12-01), TODO-sync-with-kaia-pay.
 *
 *  Headers: X-PayBo-Signature, X-PayBo-Event-Id, X-PayBo-Event-Type (apiVersion 2026-11-10)
 *  Signature: `t=<unix seconds>,v1=<hex HMAC-SHA256(whsec, "{t}.{raw_body}")>`; during the
 *  provider's secret-rotation grace there may be several `v1=` values — any match is accepted.
 *  We additionally accept our own previous secret (KAIA_PAY_WEBHOOK_SECRET_PREVIOUS) for rotation.
 *  Timestamp tolerance: 5 minutes. Comparison: constant time. No secret configured → reject all.
 */
export const KAIA_PAY_PROVIDER = 'kaia-pay';
export const KAIA_PAY_API_VERSION = '2026-11-10';
// Node lowercases incoming header names.
export const SIGNATURE_HEADER = 'x-paybo-signature';
export const EVENT_ID_HEADER = 'x-paybo-event-id';
export const EVENT_TYPE_HEADER = 'x-paybo-event-type';
export const DEFAULT_TOLERANCE_SECONDS = 300;

const EVENT_ID_RE = /^evt_[A-Za-z0-9_-]{1,120}$/;
const EVENT_TYPE_RE = /^[a-z_]{1,40}\.[a-z_]{1,40}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

function header(h: WebhookRequest['headers'], name: string): string | null {
  const v = h[name] ?? h[name.toLowerCase()];
  if (Array.isArray(v)) return v.length === 1 ? (v[0] ?? null) : null;
  return v ?? null;
}

export function parseSignatureHeader(value: string): { t: number; v1: string[] } | null {
  let t: number | null = null;
  const v1: string[] = [];
  for (const part of value.split(',')) {
    const idx = part.indexOf('=');
    if (idx <= 0) return null;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === 't') {
      if (!/^\d{1,12}$/.test(v) || t !== null) return null;
      t = Number(v);
    } else if (k === 'v1') {
      if (!HEX64_RE.test(v.toLowerCase())) return null;
      v1.push(v.toLowerCase());
    }
    // Unknown schemes (e.g. future v2) are ignored.
  }
  if (t === null || v1.length === 0 || v1.length > 5) return null;
  return { t, v1 };
}

export function signKaiaPayPayload(secret: string, t: number, rawBody: Buffer | string): string {
  return createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest('hex');
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.length <= 200 ? v : null);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null);
const obj = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/**
 * Amount in minor units from `<key>Cents` (integer) or `<key>` (BOB decimal). If both are present
 * they must agree, otherwise null (→ unparseable, fail closed). TODO-sync-with-kaia-pay.
 */
function amountMinor(d: Record<string, unknown>, key: string): number | null {
  const centsRaw = d[`${key}Cents`];
  const cents = int(centsRaw);
  if (centsRaw !== undefined && cents === null) return null;
  const raw = d[key];
  let decimal: number | null = null;
  if (typeof raw === 'number' || typeof raw === 'string') {
    try {
      decimal = decimalToMinor(raw);
    } catch {
      return null;
    }
  } else if (raw !== undefined && raw !== null) return null;
  if (cents !== null && decimal !== null && cents !== decimal) return null;
  return cents ?? decimal;
}

/** Minimized projection: only the fields we need are kept; masked payer data is not stored. */
export function normalizeKaiaPayEvent(eventType: string, body: unknown): NormalizedEventData {
  const root = obj(body) ?? {};
  const d = obj(root.data) ?? {};
  let charge: EventChargeData | null = null;
  let settlement: EventSettlementData | null = null;
  if (eventType.startsWith('charge.')) {
    const amount = d.amount;
    charge = {
      chargeId: str(d.chargeId),
      reference: str(d.reference),
      externalReference: str(d.externalReference),
      status: str(d.status),
      amount: typeof amount === 'number' && Number.isFinite(amount) ? String(amount) : str(amount),
      amountCents: int(d.amountCents),
      currency: str(d.currency),
      late: d.late === true,
      amountMismatch: d.amountMismatch === true,
      failureReason: str(d.failureReason),
      paidAt: str(d.paidAt),
      rail: str(d.provider),
      providerPaymentId: str(d.providerPaymentId),
      payerProviderTxId: str(obj(d.payer)?.providerTxId),
    };
  }
  if (eventType.startsWith('settlement.')) {
    // TODO-sync-with-kaia-pay: exact settlement payload field names/units to be verified in sandbox.
    settlement = {
      dispersionId: str(d.dispersionId),
      grossMinor: amountMinor(d, 'gross'),
      commissionMinor: amountMinor(d, 'commission'),
      netMinor: amountMinor(d, 'net'),
      count: int(d.count),
      currency: str(d.currency),
      status: str(d.status),
      lastSyncedAt: str(d.lastSyncedAt),
    };
  }
  return {
    charge,
    settlement,
    merchantStatus: eventType === 'merchant.status_changed' ? str(d.status) : null,
  };
}

export class KaiaPayWebhookVerifier implements PaymentEventVerifier {
  readonly provider = KAIA_PAY_PROVIDER;
  private readonly secrets: string[];

  constructor(opts: { secret?: string | null; previousSecret?: string | null; toleranceSeconds?: number }) {
    this.secrets = [opts.secret, opts.previousSecret].filter(
      (s): s is string => typeof s === 'string' && s.length >= 16,
    );
    this.tolerance = opts.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  }
  private readonly tolerance: number;

  verify(req: WebhookRequest): VerificationResult {
    if (this.secrets.length === 0) return { ok: false, reason: 'webhook_secret_not_configured' };
    const sigHeader = header(req.headers, SIGNATURE_HEADER);
    const eventId = header(req.headers, EVENT_ID_HEADER);
    const eventType = header(req.headers, EVENT_TYPE_HEADER);
    if (!sigHeader || !eventId || !eventType) return { ok: false, reason: 'missing_headers' };
    if (!EVENT_ID_RE.test(eventId)) return { ok: false, reason: 'invalid_event_id' };
    if (!EVENT_TYPE_RE.test(eventType)) return { ok: false, reason: 'invalid_event_type' };
    const sig = parseSignatureHeader(sigHeader);
    if (!sig) return { ok: false, reason: 'malformed_signature' };
    const nowSec = Math.floor(req.receivedAt.getTime() / 1000);
    if (Math.abs(nowSec - sig.t) > this.tolerance)
      return { ok: false, reason: 'timestamp_outside_tolerance' };

    const provided = sig.v1.map((h) => Buffer.from(h, 'hex'));
    let match = false;
    for (const secret of this.secrets) {
      const expected = Buffer.from(signKaiaPayPayload(secret, sig.t, req.rawBody), 'hex');
      for (const p of provided) {
        // Evaluate every candidate (no early exit) to keep timing independent of which matched.
        if (p.length === expected.length && timingSafeEqual(p, expected)) match = true;
      }
    }
    if (!match) return { ok: false, reason: 'signature_mismatch' };

    let body: unknown;
    try {
      body = JSON.parse(req.rawBody.toString('utf8'));
    } catch {
      return { ok: false, reason: 'invalid_json' };
    }
    const root = obj(body);
    if (!root) return { ok: false, reason: 'invalid_body' };
    // If the body repeats id/type, they must agree with the signed headers.
    if (typeof root.id === 'string' && root.id !== eventId) return { ok: false, reason: 'event_id_mismatch' };
    if (typeof root.type === 'string' && root.type !== eventType)
      return { ok: false, reason: 'event_type_mismatch' };

    return {
      ok: true,
      event: {
        provider: KAIA_PAY_PROVIDER,
        eventId,
        eventType,
        signedAt: new Date(sig.t * 1000),
        data: normalizeKaiaPayEvent(eventType, body),
      },
    };
  }
}
