import { z } from 'zod';
import { decimalToMinor, minorToDecimalString } from '../../../domain/money.js';
import {
  type CreateChargeRequest,
  type PaymentProvider,
  type ProviderCharge,
  ProviderError,
  type ProviderLimits,
  type ProviderPaymentStatus,
  type SettlementInfo,
} from '../../../ports/payments.js';
import { KAIA_PAY_PROVIDER } from './webhook-verifier.js';

/**
 * Kaia Pay merchant REST adapter (primary backend path) — contract: provisional (2026-12-01),
 * TODO-sync-with-kaia-pay. Auth: `Authorization: Bearer <KAIA_PAY_API_KEY>` (pbk_live_/pbk_test_).
 * The API key is never logged. This adapter never implements the settlement rail and never
 * builds or rewrites QR data: it passes through what the provider returns.
 */
export interface KaiaPayRestOptions {
  baseUrl: string;
  apiKey: string;
  /** QR lifetime in minutes (`tiempoDuracion`, 1–999). Omit to use the provider default. */
  qrDurationMinutes?: number | null;
  /** Optional `nombreComercio` (≤ 20 chars). */
  merchantDisplayName?: string | null;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const envelope = z.union([
  z.object({ ok: z.literal(true), data: z.unknown() }),
  z.object({
    ok: z.literal(false),
    error: z.object({
      code: z.string().max(100),
      message: z.string().max(500).nullish(),
      details: z.unknown().optional(),
    }),
  }),
]);

/** Absent, null, empty or not a URL → null. */
const lenientUrl = z
  .unknown()
  .transform((v) => (typeof v === 'string' && z.string().url().safeParse(v).success ? v : null));

const chargeData = z
  .object({
    chargeId: z.string().regex(/^ch_[A-Za-z0-9_-]+$/),
    reference: z.string().regex(/^KPY-[0-9a-fA-F]{16}$/),
    status: z.string(),
    amount: z.union([z.number(), z.string()]),
    amountCents: z.number().int(),
    currency: z.string(),
    expiresAt: z.string(),
    // The provider sends `qr.payload: null` when the QR is delivered as an image only: every QR field is
    // nullable, and an unusable link is dropped (null) instead of failing the whole (payable) charge.
    qr: z
      .object({ payload: z.string().nullish(), imagePngBase64: z.string().nullish() })
      .passthrough()
      .nullish(),
    qr_image_url: lenientUrl,
    qr_page_url: lenientUrl,
  })
  .passthrough();

/** Schema issue paths/codes only (never values): safe to log. */
function safeIssues(err: z.ZodError): Array<{ path: string; code: string }> {
  return err.issues.slice(0, 10).map((i) => ({ path: i.path.join('.').slice(0, 100), code: i.code }));
}

const statusData = z
  .object({
    status: z.string(),
    paid: z.boolean().nullish(),
    paidAt: z.string().nullish(),
    amountCents: z.number().int().nullish(),
    currency: z.string().nullish(),
  })
  .passthrough();

// ------------------------------------------------------------------ limits (tolerant parser)
/**
 * The /v1/limits response shape is NOT documented (TODO-sync-with-kaia-pay). This parser accepts a
 * few plausible shapes and FAILS CLOSED (throws) if it cannot determine both the per-charge maximum
 * and the remaining amount in the rolling window. Amount keys ending in `Cents` are integers in
 * minor units; other amount keys are BOB decimals.
 */
const PER_CHARGE_KEYS = [
  'perChargeMax',
  'maxPerCharge',
  'perChargeLimit',
  'perCharge',
  'maxAmountPerCharge',
  'perTx',
];
const WINDOW_CONTAINER_KEYS = ['rolling7d', 'rolling7Days', 'rollingWindow', 'window', 'weekly'];
const REMAINING_KEYS = ['remaining', 'windowRemaining', 'remainingAmount', 'available'];
const WINDOW_MAX_KEYS = ['max', 'limit', 'windowMax', 'maxAmount', 'weeklyLimit'];
/** Flat window fields of the documented shape (`weeklyRemaining`, `weeklyLimit`, `weeklyUsed`). */
const FLAT_REMAINING_KEYS = ['weeklyRemaining'];
const FLAT_USED_KEYS = ['weeklyUsed'];
const USED_KEYS = ['used', 'windowUsed', 'usedAmount', 'consumed'];

function readAmount(o: Record<string, unknown>, key: string): number | null {
  const cents = o[`${key}Cents`];
  if (typeof cents === 'number' && Number.isSafeInteger(cents) && cents >= 0) return cents;
  const v = o[key];
  if (typeof v === 'number' || typeof v === 'string') {
    try {
      const m = decimalToMinor(v);
      return m >= 0 ? m : null;
    } catch {
      return null;
    }
  }
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const inner = v as Record<string, unknown>;
    return readAmount(inner, 'amount') ?? readAmount(inner, 'max') ?? readAmount(inner, 'limit');
  }
  return null;
}

function firstAmount(o: Record<string, unknown>, keys: string[]): { value: number; key: string } | null {
  for (const k of keys) {
    const v = readAmount(o, k);
    if (v !== null) return { value: v, key: k };
  }
  return null;
}

export function parseKaiaPayLimits(data: unknown): ProviderLimits {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('limits: not an object');
  const root = data as Record<string, unknown>;
  const scope = (root.limits && typeof root.limits === 'object' ? root.limits : root) as Record<
    string,
    unknown
  >;
  const per = firstAmount(scope, PER_CHARGE_KEYS);
  let windowObj: Record<string, unknown> | null = null;
  let windowKey = '';
  for (const k of WINDOW_CONTAINER_KEYS) {
    const w = scope[k];
    if (w && typeof w === 'object' && !Array.isArray(w)) {
      windowObj = w as Record<string, unknown>;
      windowKey = k;
      break;
    }
  }
  let remaining: { value: number; key: string } | null = null;
  const centsObj =
    scope.cents && typeof scope.cents === 'object' && !Array.isArray(scope.cents)
      ? (scope.cents as Record<string, unknown>)
      : null;
  if (!windowObj) {
    // Documented flat shape: `weeklyRemaining` (or `weeklyLimit` − `weeklyUsed`), read from `cents` first
    // (integer minor units) and then from the decimal amount strings.
    remaining =
      (centsObj ? firstAmount(centsObj, FLAT_REMAINING_KEYS) : null) ??
      firstAmount(scope, FLAT_REMAINING_KEYS);
    if (!remaining) {
      const max =
        (centsObj ? firstAmount(centsObj, ['weeklyLimit']) : null) ?? firstAmount(scope, ['weeklyLimit']);
      const used =
        (centsObj ? firstAmount(centsObj, FLAT_USED_KEYS) : null) ?? firstAmount(scope, FLAT_USED_KEYS);
      if (max && used)
        remaining = { value: Math.max(0, max.value - used.value), key: `${max.key}-${used.key}` };
    }
  }
  if (windowObj) {
    remaining = firstAmount(windowObj, REMAINING_KEYS);
    if (!remaining) {
      const max = firstAmount(windowObj, WINDOW_MAX_KEYS);
      const used = firstAmount(windowObj, USED_KEYS);
      if (max && used)
        remaining = { value: Math.max(0, max.value - used.value), key: `${max.key}-${used.key}` };
    }
  }
  const perFinal = per ?? (centsObj ? firstAmount(centsObj, ['perTx']) : null);
  if (!perFinal || !remaining) throw new Error('limits: could not determine per-charge and window limits');
  return {
    perChargeMaxMinor: perFinal.value,
    windowRemainingMinor: remaining.value,
    source: `${perFinal.key};${windowKey ? `${windowKey}.` : ''}${remaining.key}`,
  };
}

// ------------------------------------------------------------------ adapter
export class KaiaPayRestProvider implements PaymentProvider {
  readonly name = KAIA_PAY_PROVIDER;
  constructor(private readonly opts: KaiaPayRestOptions) {
    if (!/^pbk_(live|test)_/.test(opts.apiKey)) throw new Error('KAIA_PAY_API_KEY has an unexpected format');
  }

  private async request(
    method: 'GET' | 'POST',
    path: string,
    opts: { body?: Record<string, unknown>; idempotencyKey?: string } = {},
  ): Promise<{ status: number; data: unknown }> {
    const f = this.opts.fetchImpl ?? fetch;
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.opts.apiKey}`,
      accept: 'application/json',
    };
    if (opts.body) headers['content-type'] = 'application/json';
    if (opts.idempotencyKey) headers['idempotency-key'] = opts.idempotencyKey;
    let res: Response;
    try {
      res = await f(`${this.opts.baseUrl.replace(/\/$/, '')}${path}`, {
        method,
        headers,
        body: opts.body ? JSON.stringify(opts.body) : undefined,
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 10_000),
        redirect: 'error',
      });
    } catch {
      // Unknown outcome (network/timeout). Caller decides; never includes request data in the message.
      throw new Error(`Kaia Pay request failed: ${method} ${path.split('?')[0]}`);
    }
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      throw new ProviderError('INVALID_RESPONSE', 'Non-JSON response from provider', res.status);
    }
    const env = envelope.safeParse(json);
    if (!env.success) throw new ProviderError('INVALID_RESPONSE', 'Unexpected response envelope', res.status);
    if (!env.data.ok)
      throw new ProviderError(env.data.error.code, env.data.error.message ?? 'Provider error', res.status);
    return { status: res.status, data: env.data.data };
  }

  /** POST /v1/charges — amount sent as an exact 2-decimal BOB value; one-time QR (`usoUnico`). */
  async createCharge(req: CreateChargeRequest): Promise<ProviderCharge> {
    // Local validation failures are definitive (400): nothing was sent to the provider.
    if (req.currency !== 'BOB')
      throw new ProviderError('UNSUPPORTED_CURRENCY', 'Kaia Pay charges are BOB only', 400);
    if (req.amountMinor < 1) throw new ProviderError('VALIDATION_ERROR', 'Amount must be ≥ 0.01', 400);
    if (req.idempotencyKey.length < 8 || req.idempotencyKey.length > 64) {
      throw new ProviderError('VALIDATION_ERROR', 'Idempotency key must be 8–64 chars', 400);
    }
    const amountDecimal = minorToDecimalString(req.amountMinor);
    const body: Record<string, unknown> = {
      // Number(d) for a ≤2-decimal string serializes to the same digits (shortest round-trip form).
      amount: Number(amountDecimal),
      description: req.description.slice(0, 120),
      usoUnico: true,
      externalReference: req.quoteId.slice(0, 100),
      metadata: { orderId: req.orderId, quoteId: req.quoteId },
    };
    if (this.opts.qrDurationMinutes) body.tiempoDuracion = this.opts.qrDurationMinutes;
    if (this.opts.merchantDisplayName) body.nombreComercio = this.opts.merchantDisplayName.slice(0, 20);
    const { status, data } = await this.request('POST', '/v1/charges', {
      body,
      idempotencyKey: req.idempotencyKey,
    });
    // A malformed 2xx payload means the provider did create/know the charge: the caller treats it as
    // outcome-unknown (same idempotency key on retry). Only the failing schema paths travel with it.
    const parsed = chargeData.safeParse(data);
    if (!parsed.success)
      throw new ProviderError('INVALID_RESPONSE', 'Unexpected charge payload', status, {
        issues: safeIssues(parsed.error),
      });
    const d = parsed.data;
    let amountMinor: number;
    try {
      amountMinor = decimalToMinor(d.amount);
    } catch {
      amountMinor = Number.NaN;
    }
    const expiresAt = new Date(d.expiresAt);
    if (Number.isNaN(expiresAt.getTime()))
      throw new ProviderError('INVALID_RESPONSE', 'Invalid expiresAt', status);
    return {
      providerChargeId: d.chargeId,
      reference: d.reference,
      status: d.status,
      amountMinor,
      amountCents: d.amountCents,
      currency: d.currency,
      expiresAt,
      qr: {
        payload: d.qr?.payload || null,
        imagePngBase64: d.qr?.imagePngBase64 || null,
        imageUrl: d.qr_image_url ?? null,
        pageUrl: d.qr_page_url ?? null,
      },
    };
  }

  /** GET /v1/payments/status — informational only, never transitions an order. */
  async getPaymentStatus(ref: { chargeId: string } | { reference: string }): Promise<ProviderPaymentStatus> {
    const qs =
      'chargeId' in ref
        ? `chargeId=${encodeURIComponent(ref.chargeId)}`
        : `reference=${encodeURIComponent(ref.reference)}`;
    const { data } = await this.request('GET', `/v1/payments/status?${qs}`);
    const d = statusData.parse(data);
    return {
      status: d.status,
      paid: d.paid ?? false,
      paidAt: d.paidAt ?? null,
      amountCents: d.amountCents ?? null,
      currency: d.currency ?? null,
    };
  }

  /** GET /v1/limits — tolerant parser, fails closed. */
  async getLimits(): Promise<ProviderLimits> {
    const { data } = await this.request('GET', '/v1/limits');
    return parseKaiaPayLimits(data);
  }

  /** GET /v1/settlements/latest — read-only backup (provider syncs 08:00 and 12:00 America/La_Paz). */
  async getLatestSettlement(): Promise<SettlementInfo> {
    const { data } = await this.request('GET', '/v1/settlements/latest');
    const d = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
    const amt = (k: string) => readAmount(d, k);
    // TODO-sync-with-kaia-pay: field names of the settlement payload; transactions[] rows carry no
    // chargeId/KPY reference, so reconciliation is batch-level only.
    return {
      dispersionId: typeof d.dispersionId === 'string' ? d.dispersionId : null,
      grossMinor: amt('gross'),
      commissionMinor: amt('commission'),
      netMinor: amt('net'),
      count: typeof d.count === 'number' ? d.count : null,
      lastSyncedAt: typeof d.lastSyncedAt === 'string' ? d.lastSyncedAt : null,
      status: typeof d.status === 'string' ? d.status : null,
    };
  }

  // ---- Additional wrapped endpoints (ops/finance use; not exposed as agent tools) ----
  async listCharges(): Promise<unknown> {
    return (await this.request('GET', '/v1/charges')).data;
  }
  async getCharge(chargeId: string): Promise<unknown> {
    return (await this.request('GET', `/v1/charges/${encodeURIComponent(chargeId)}`)).data;
  }
  async getChargeQr(chargeId: string): Promise<unknown> {
    return (await this.request('GET', `/v1/charges/${encodeURIComponent(chargeId)}/qr`)).data;
  }
  async cancelCharge(chargeId: string, idempotencyKey: string): Promise<unknown> {
    return (
      await this.request('POST', `/v1/charges/${encodeURIComponent(chargeId)}/cancel`, {
        idempotencyKey,
        body: {},
      })
    ).data;
  }
  async refreshCharge(chargeId: string): Promise<unknown> {
    return (await this.request('POST', `/v1/charges/${encodeURIComponent(chargeId)}/refresh`, { body: {} }))
      .data;
  }
}
