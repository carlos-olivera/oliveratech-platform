import { createHash } from 'node:crypto';
import {
  type ChargeData,
  createChargeRequest,
  idempotencyKeyHeader,
  type WebhookEvent,
} from '../../lib/contracts/pay.js';
import { paySignatureHeader } from '../../lib/signing.js';
import { bearerOf, parseJson, randHex, sendJson, sendText } from '../http.js';
import type { RequestCtx, World } from '../world.js';

/** 1×1 transparent PNG: a valid image, no real QR content. */
export const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const QR_ID_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const DEFAULT_QR_MINUTES = 15;
const WEEKLY_LIMIT_CENTS = 20_000_000;
const PER_TX_CENTS = 500_000;

interface SimCharge {
  data: ChargeData;
  idempotencyKey: string;
  bodyHash: string;
  qrId: string;
  payments: number;
}

const charges = new Map<string, SimCharge>();
const byKey = new Map<string, string>();
const byQuote = new Map<string, string[]>();

const dec = (cents: number) => (cents / 100).toFixed(2);
const qrId = () =>
  Array.from({ length: 12 }, () => QR_ID_CHARS[Math.floor(Math.random() * QR_ID_CHARS.length)]).join('');
const digits = (n: number) => Array.from({ length: n }, () => Math.floor(Math.random() * 10)).join('');
const laPazDay = (d: Date) => new Date(d.getTime() - 4 * 3_600_000).toISOString().slice(0, 10);
const err = (code: string, message: string, details?: Record<string, unknown>) => ({
  ok: false,
  error: { code, message, ...(details ? { details } : {}) },
});

export function findCharge(ref: {
  chargeId?: string;
  quoteId?: string;
  reference?: string;
}): SimCharge | null {
  if (ref.chargeId) return charges.get(ref.chargeId) ?? null;
  if (ref.reference) return [...charges.values()].find((c) => c.data.reference === ref.reference) ?? null;
  const ids = ref.quoteId ? (byQuote.get(ref.quoteId) ?? []) : [];
  const last = ids.at(-1);
  return last ? (charges.get(last) ?? null) : null;
}

export function newCharge(
  body: ReturnType<typeof createChargeRequest.parse>,
  key: string,
  bodyHash: string,
  now: Date,
  expiresInMs: number,
): SimCharge {
  const id = qrId();
  const cents = Math.round(body.amount * 100);
  const expiresAt = new Date(now.getTime() + expiresInMs).toISOString();
  const data: ChargeData = {
    chargeId: `ch_${randHex(32)}`,
    reference: `KPY-${randHex(16)}`,
    status: 'qr_issued',
    amount: dec(cents),
    amountCents: cents,
    currency: 'BOB',
    description: body.description,
    externalReference: body.externalReference,
    metadata: { ...body.metadata },
    provider: 'gateway',
    providerPaymentId: digits(20),
    qr: { payload: null, imagePngBase64: TINY_PNG_BASE64, expiresAt },
    expiresAt,
    qrParams: {
      fechaVencimiento: laPazDay(now),
      tiempoDuracion: body.tiempoDuracion ?? DEFAULT_QR_MINUTES,
      pos: 'KAIA-Pay',
      cajero: 'Agentic',
      canal: 'WEB',
      nombreComercio: body.nombreComercio ?? null,
      usoUnico: true,
      rule: 'today_default_duration',
      requested: { usoUnico: true },
    },
    paidAt: null,
    payer: null,
    amountMismatch: null,
    failureReason: null,
    cancelledAt: null,
    createdAt: now.toISOString(),
    serverDate: { today: laPazDay(now), timezone: 'America/La_Paz' },
    qrPayable: true,
    qr_image_url: `https://pay.sandbox.test/q/${id}.png`,
    qr_page_url: `https://pay.sandbox.test/q/${id}`,
    qr_link_expires_at: expiresAt,
  };
  return { data, idempotencyKey: key, bodyHash, qrId: id, payments: 0 };
}

function store(c: SimCharge) {
  charges.set(c.data.chargeId, c);
  byKey.set(c.idempotencyKey, c.data.chargeId);
  const q = c.data.metadata.quoteId;
  byQuote.set(q, [...(byQuote.get(q) ?? []), c.data.chargeId]);
}

export async function handlePay(ctx: RequestCtx, world: World): Promise<void> {
  const { method, url, res } = ctx;
  const path = url.pathname;
  const authOk = bearerOf(ctx.req) === world.secrets.payApiKey;

  // Public QR page / image (what the customer opens); no auth.
  const q = /^\/q\/([A-Za-z0-9]{12})(\.png)?$/.exec(path);
  if (method === 'GET' && q) {
    const known = [...charges.values()].some((c) => c.qrId === q[1]);
    ctx.log({ route: 'GET /q/:id', status: known ? 200 : 404, keys: { qrId: q[1] as string }, reqOk: true });
    if (!known) return sendText(res, 404, 'not found');
    if (q[2]) {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(Buffer.from(TINY_PNG_BASE64, 'base64'));
      return;
    }
    return sendText(res, 200, '<!doctype html><title>QR</title><img src="./x.png">');
  }

  if (!authOk) {
    ctx.log({ route: `${method} ${path}`, status: 401, keys: {}, reqOk: false, issues: ['bad_api_key'] });
    return sendJson(res, 401, err('UNAUTHORIZED', 'Invalid API key'));
  }

  if (method === 'POST' && path === '/v1/charges') return createCharge(ctx, world);

  if (method === 'GET' && path === '/v1/limits') {
    const keys = {};
    const fault = world.faults.take('pay', 'GET /v1/limits', keys);
    if (fault?.kind === '5xx') {
      ctx.log({ route: 'GET /v1/limits', status: 503, keys, reqOk: true, fault: fault.kind });
      return sendJson(res, 503, err('UNAVAILABLE', 'Temporarily unavailable'));
    }
    const used = 0;
    const data: Record<string, unknown> = {
      currency: 'BOB',
      perTx: dec(PER_TX_CENTS),
      weeklyLimit: dec(WEEKLY_LIMIT_CENTS),
      weeklyUsed: dec(used),
      weeklyRemaining: dec(WEEKLY_LIMIT_CENTS - used),
      cents: {
        perTxCents: PER_TX_CENTS,
        weeklyLimitCents: WEEKLY_LIMIT_CENTS,
        weeklyUsedCents: used,
        weeklyRemainingCents: WEEKLY_LIMIT_CENTS - used,
      },
      windowDays: 7,
      demoEndsAt: null,
      status: 'active',
    };
    if (fault?.kind === 'unreadable') {
      // Neither the per-charge maximum nor the window: the platform must fail closed.
      delete data.perTx;
      delete data.weeklyRemaining;
      delete data.weeklyLimit;
      delete data.cents;
    }
    ctx.log({
      route: 'GET /v1/limits',
      status: 200,
      keys,
      reqOk: true,
      ...(fault ? { fault: fault.kind } : {}),
    });
    return sendJson(res, 200, { ok: true, data });
  }

  if (method === 'GET' && path === '/v1/payments/status') {
    // Same two lookups as the client: by charge id or by the payment reference.
    const chargeId = url.searchParams.get('chargeId') ?? undefined;
    const reference = url.searchParams.get('reference') ?? undefined;
    const c = findCharge(chargeId ? { chargeId } : { reference });
    ctx.log({
      route: 'GET /v1/payments/status',
      status: c ? 200 : 404,
      keys: { chargeId: c?.data.chargeId ?? '', ...(reference ? { reference } : {}) },
      reqOk: !!(chargeId || reference),
    });
    if (!c) return sendJson(res, 404, err('NOT_FOUND', 'Charge not found'));
    return sendJson(res, 200, {
      ok: true,
      data: {
        chargeId: c.data.chargeId,
        status: c.data.status,
        paid: c.data.status === 'paid' || c.data.status === 'paid_late',
        paidAt: c.data.paidAt,
        amountCents: c.data.amountCents,
        currency: c.data.currency,
      },
    });
  }

  if (method === 'GET' && path === '/v1/charges') {
    ctx.log({ route: 'GET /v1/charges', status: 200, keys: {}, reqOk: true });
    return sendJson(res, 200, { ok: true, data: [...charges.values()].map((c) => c.data) });
  }
  const m = /^\/v1\/charges\/(ch_[0-9a-f]{32})(\/qr|\/cancel|\/refresh)?$/.exec(path);
  if (m) {
    const c = charges.get(m[1] as string);
    const route = `${method} /v1/charges/:id${m[2] ?? ''}`;
    // Methods as the client uses them: GET (charge, /qr), POST (/cancel with an Idempotency-Key, /refresh).
    const expected = m[2] === '/cancel' || m[2] === '/refresh' ? 'POST' : 'GET';
    if (method !== expected) {
      ctx.log({ route, status: 405, keys: { chargeId: m[1] as string }, reqOk: false, issues: ['method'] });
      return sendJson(res, 405, err('METHOD_NOT_ALLOWED', 'Method not allowed'));
    }
    const keyHeader = ctx.req.headers['idempotency-key'];
    if (m[2] === '/cancel' && (typeof keyHeader !== 'string' || keyHeader.length === 0)) {
      ctx.log({
        route,
        status: 400,
        keys: { chargeId: m[1] as string },
        reqOk: false,
        issues: ['idempotency_key'],
      });
      return sendJson(res, 400, err('IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header required'));
    }
    ctx.log({ route, status: c ? 200 : 404, keys: { chargeId: m[1] as string }, reqOk: true });
    if (!c) return sendJson(res, 404, err('NOT_FOUND', 'Charge not found'));
    if (m[2] === '/cancel' && method === 'POST') {
      c.data.status = 'cancelled';
      c.data.cancelledAt = new Date().toISOString();
    }
    if (m[2] === '/qr')
      return sendJson(res, 200, { ok: true, data: { qr: c.data.qr, qr_page_url: c.data.qr_page_url } });
    return sendJson(res, 200, { ok: true, data: c.data });
  }
  if (method === 'GET' && path === '/v1/settlements/latest') {
    ctx.log({ route: 'GET /v1/settlements/latest', status: 200, keys: {}, reqOk: true });
    return sendJson(res, 200, { ok: true, data: { dispersionId: null, status: 'none' } });
  }
  ctx.log({ route: 'unknown', status: 404, keys: {}, reqOk: false, unknown: true });
  return sendJson(res, 404, err('NOT_FOUND', 'Unknown route'));
}

async function createCharge(ctx: RequestCtx, world: World): Promise<void> {
  const { res, req } = ctx;
  const json = parseJson(ctx.raw);
  const parsed = createChargeRequest.safeParse(json);
  const keyHeader = req.headers['idempotency-key'];
  const key = typeof keyHeader === 'string' ? keyHeader : '';
  const keyOk = idempotencyKeyHeader.safeParse(key).success;
  const keys: Record<string, string> = parsed.success
    ? { quoteId: parsed.data.metadata.quoteId, orderId: parsed.data.metadata.orderId, idempotencyKey: key }
    : { idempotencyKey: key };
  const issues = [
    ...(parsed.success ? [] : parsed.error.issues.map((i) => `${i.path.join('.')}:${i.code}`)),
    ...(keyOk ? [] : ['idempotency-key:invalid']),
  ];
  const route = 'POST /v1/charges';
  if (!parsed.success || !keyOk) {
    ctx.log({ route, status: 400, keys, reqOk: false, issues, body: json });
    return sendJson(res, 400, err('VALIDATION_ERROR', 'Invalid request', { issues }));
  }
  const body = parsed.data;
  const bodyHash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  const fault = world.faults.take('pay', route, keys);
  const logged = (status: number) =>
    ctx.log({ route, status, keys, reqOk: true, body, ...(fault ? { fault: fault.kind } : {}) });
  const p = fault?.params ?? {};
  // A slow provider: any fault may first wait (e.g. IDEMPOTENCY_IN_PROGRESS answered after several seconds).
  if (p.delayMs) await new Promise((r) => setTimeout(r, Number(p.delayMs)));

  if (fault) {
    switch (fault.kind) {
      case 'definitive':
        logged(Number(p.status ?? 422));
        return sendJson(
          res,
          Number(p.status ?? 422),
          err(String(p.code ?? 'MERCHANT_INACTIVE'), 'Merchant is not active'),
        );
      case 'transient':
        logged(502);
        return sendJson(res, 502, err('UPSTREAM_ERROR', 'Bad gateway'));
      case '5xx':
        logged(503);
        return sendJson(res, 503, err('UNAVAILABLE', 'Service unavailable'));
      case 'non_json':
        logged(Number(p.status ?? 502));
        return sendText(res, Number(p.status ?? 502), '<html><body>Bad gateway</body></html>');
      case 'bad_envelope':
        logged(Number(p.status ?? 201));
        return sendJson(res, Number(p.status ?? 201), { unexpected: true });
      case 'missing_data':
        logged(201);
        return sendJson(res, 201, { ok: true });
      case 'in_progress':
        logged(409);
        return sendJson(res, 409, err('IDEMPOTENCY_IN_PROGRESS', 'A request with this key is in progress'));
      default:
        break;
    }
  }

  const existingId = byKey.get(key);
  if (existingId) {
    const existing = charges.get(existingId) as SimCharge;
    if (existing.bodyHash !== bodyHash) {
      logged(409);
      return sendJson(
        res,
        409,
        err('IDEMPOTENCY_KEY_REUSED', 'Idempotency key reused with a different body'),
      );
    }
    logged(200);
    return sendJson(res, 200, { ok: true, data: existing.data });
  }

  const now = new Date();
  const expiresMs =
    fault?.kind === 'short_expiry' ? Number(p.seconds ?? 20) * 1000 : DEFAULT_QR_MINUTES * 60_000;
  const c = newCharge(body, key, bodyHash, now, expiresMs);
  if (fault?.kind === 'no_qr') {
    c.data.qr = { payload: null, imagePngBase64: null, expiresAt: c.data.expiresAt };
    c.data.qr_image_url = null;
    c.data.qr_page_url = null;
  }
  if (fault?.kind === 'with_payload') c.data.qr.payload = `000201E2E${randHex(24)}`;
  if (fault?.kind === 'amount_mismatch') {
    c.data.amountCents += 100;
    c.data.amount = dec(c.data.amountCents);
  }
  store(c);
  if (fault?.kind === 'hang') {
    // The charge exists at the provider, but the answer never arrives (outcome unknown for the client).
    logged(0);
    setTimeout(() => ctx.req.socket.destroy(), Number(p.ms ?? 12_000)).unref();
    return;
  }
  logged(201);
  return sendJson(res, 201, { ok: true, data: c.data });
}

// ------------------------------------------------------------------ webhooks (sim → platform)

export interface DeliveryResult {
  status: number;
  body: unknown;
  eventId: string;
}

export interface PayEventOptions {
  chargeId?: string;
  quoteId?: string;
  type?: string;
  /** paid | paid_late | expired | failed | cancelled */
  status?: string;
  late?: boolean;
  amountCents?: number;
  amountMismatch?: boolean;
  eventId?: string;
  /** Deliver the same event N times (duplicate delivery). */
  deliveries?: number;
  signature?: 'good' | 'bad' | 'stale' | 'missing';
  /** A second, distinct payment of the same charge (new provider payment id and event id). */
  secondPayment?: boolean;
}

export async function deliverPayEvent(
  world: World,
  o: PayEventOptions,
): Promise<{ results: DeliveryResult[]; charge: ChargeData | null }> {
  const c = findCharge(o);
  if (!c) return { results: [], charge: null };
  const type = o.type ?? 'charge.paid';
  const now = new Date();
  if (type === 'charge.paid') {
    c.payments += 1;
    const late = o.late ?? now.getTime() > Date.parse(c.data.expiresAt);
    c.data.status = (o.status as ChargeData['status']) ?? (late ? 'paid_late' : 'paid');
    c.data.paidAt = now.toISOString();
    if (o.secondPayment) c.data.providerPaymentId = digits(20);
  } else if (type === 'charge.expired') c.data.status = 'expired';
  else if (type === 'charge.failed') c.data.status = 'failed';
  else if (type === 'charge.cancelled') c.data.status = 'cancelled';
  const amountCents = o.amountCents ?? c.data.amountCents;
  const event: WebhookEvent = {
    id: o.eventId ?? `evt_${randHex(24)}`,
    type,
    apiVersion: '2026-11-10',
    createdAt: now.toISOString(),
    data: {
      chargeId: c.data.chargeId,
      reference: c.data.reference,
      externalReference: c.data.externalReference,
      status: o.status ?? c.data.status,
      amount: dec(amountCents),
      amountCents,
      currency: 'BOB',
      late: o.late ?? c.data.status === 'paid_late',
      amountMismatch: o.amountMismatch ?? false,
      paidAt: c.data.paidAt,
      provider: 'gateway',
      providerPaymentId: c.data.providerPaymentId,
      payer: type === 'charge.paid' ? { providerTxId: `TX${digits(12)}` } : null,
    },
  };
  const raw = JSON.stringify(event);
  const results: DeliveryResult[] = [];
  for (let i = 0; i < (o.deliveries ?? 1); i++) {
    const t = Math.floor(Date.now() / 1000) - (o.signature === 'stale' ? 301 : 0);
    const secret =
      o.signature === 'bad' ? `${world.secrets.payWebhookSecret}-wrong` : world.secrets.payWebhookSecret;
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-paybo-event-id': event.id,
      'x-paybo-event-type': event.type,
    };
    if (o.signature !== 'missing') headers['x-paybo-signature'] = paySignatureHeader(secret, t, raw);
    try {
      const r = await fetch(world.payWebhookUrl, {
        method: 'POST',
        headers,
        body: raw,
        signal: AbortSignal.timeout(10_000),
      });
      results.push({ status: r.status, body: await r.json().catch(() => null), eventId: event.id });
    } catch (e) {
      results.push({ status: 0, body: String((e as Error).message), eventId: event.id });
    }
  }
  return { results, charge: c.data };
}
