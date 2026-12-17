import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { WEB_SID_RE } from '../application/web-conversation-service.js';
import { WEB_CID_RE } from '../domain/web-agent.js';
import type { Services } from '../application/services.js';
import { RateLimiter } from '../domain/rate-limit.js';
import { RcAdminError } from '../domain/rc-limits.js';
import { DISCOUNT_CODE_STATUSES } from '../domain/discount-code.js';
import { decimalToMinor } from '../domain/money.js';
import { DiscountAdminError } from '../application/discount-code-service.js';
import type { Authenticator } from '../mcp/auth.js';
import type { ToolExecutor } from '../mcp/executor.js';
import { createMcpServerForAgent } from '../mcp/server.js';
import type { Logger } from '../observability/logger.js';
import type { AnalyticsRelay } from './analytics-relay.js';
import { createPortalHandler } from './portal.js';

export interface HttpOptions {
  mcpMaxBodyBytes: number;
  webhookMaxBodyBytes: number;
  webhookPath: string;
  /** WhatsApp Cloud API webhook; null/absent = channel disabled (route does not exist → 404). */
  whatsapp?: { path: string; maxBodyBytes: number } | null;
  /** ElevenLabs post-call webhook (POST ELEVENLABS_WEBHOOK_ROUTE); null/absent = route does not exist. */
  elevenlabs?: { maxBodyBytes: number } | null;
  /** Public widget status (GET PUBLIC_STATUS_ROUTE); null/absent = route does not exist. */
  publicStatus?: {
    allowedOrigins: readonly string[];
    originPattern: RegExp | null;
    ratePerMinute: number;
    /**
     * Per-IP limit of the payment-status and resume routes (PUBLIC_PAYMENT_STATUS_RATE_LIMIT_PER_MINUTE,
     * default 60); each route has its own bucket. Lookups of an unknown cid also take from a tighter
     * per-IP failure brake (PUBLIC_CID_MISSES_PER_MINUTE).
     */
    paymentStatusRatePerMinute?: number;
    /** Take the client IP from the last X-Forwarded-For entry (set by our trusted proxy). */
    trustProxy: boolean;
  } | null;
  /** Public landing analytics relay (POST ANALYTICS_RELAY_ROUTE); null/absent = route does not exist. */
  analyticsRelay?: AnalyticsRelay | null;
  /**
   * Finance release of awaiting_balance orders (POST RC_RELEASE_ROUTE, Bearer OT_FINANCE_RELEASE_TOKEN).
   * null/absent (token unset) or OT_RC_ENABLED=false = route does not exist (404).
   */
  rcRelease?: { token: string; ratePerMinute: number; trustProxy: boolean } | null;
  /**
   * Reseller provider caps / FX admin (GET+POST RC_LIMITS_ROUTE and RC_FX_ROUTE, Bearer
   * OT_RC_LIMITS_ADMIN_TOKEN — a token of its own, never the release token). null/absent (token unset) or
   * OT_RC_ENABLED=false = routes do not exist.
   */
  rcLimits?: { token: string; ratePerMinute: number; trustProxy: boolean } | null;
  /** Resend Inbound webhook (POST EMAIL_INBOUND_WEBHOOK_ROUTE); null/absent = route does not exist. */
  emailInbound?: { maxBodyBytes: number } | null;
  /**
   * One-time discount codes admin (DISCOUNT_ADMIN_ROUTE and below, Bearer OT_DISCOUNT_ADMIN_TOKEN — a token of its
   * own). null/absent (token unset) = routes do not exist (404).
   */
  discountAdmin?: { token: string; ratePerMinute: number; trustProxy: boolean } | null;
}

export const RC_RELEASE_ROUTE = '/admin/rc/release-pending';
const RC_RELEASE_MAX_BODY_BYTES = 1024;
const rcReleaseBody = z.strictObject({
  dry_run: z.boolean().optional(),
  max_orders: z.number().int().min(1).max(200).optional(),
});

export const RC_LIMITS_ROUTE = '/admin/rc/limits';
export const RC_FX_ROUTE = '/admin/rc/fx-rate';
const RC_ADMIN_MAX_BODY_BYTES = 2048;
const amountInput = z.union([z.string().max(20), z.number()]);
const rcLimitsBody = z.strictObject({
  max_order_usd: amountInput.optional(),
  max_day_usd: amountInput.optional(),
  effective_until: z.string().max(40).optional(),
  reason: z.string().max(500),
  requested_by: z.string().max(120),
  request_id: z.string().max(100).optional(),
  dry_run: z.boolean().optional(),
});
const rcFxBody = z.strictObject({
  currency_pair: z.string().max(7),
  rate: amountInput,
  source_url: z.string().max(300),
  rate_date: z.string().max(10),
  reason: z.string().max(500),
  requested_by: z.string().max(120),
  request_id: z.string().max(100).optional(),
  dry_run: z.boolean().optional(),
  force: z.boolean().optional(),
});

export const DISCOUNT_ADMIN_ROUTE = '/admin/discount-codes';
const DISCOUNT_ADMIN_MAX_BODY_BYTES = 2048;
const discountCreateBody = z.strictObject({
  code: z.string().max(100),
  product_type: z
    .string()
    .regex(/^[a-z0-9-]{2,40}$/)
    .optional(),
  plan: z.string().regex(/^[a-z0-9-]{2,40}$/),
  term_months: z.number().int().min(1).max(60),
  seats: z.number().int().min(1).max(10_000),
  // Bs with up to 2 decimals, VAT included ("1234.50" or 1234.5).
  final_total_bs: amountInput,
  note: z.string().max(500).optional(),
  created_by: z.string().min(1).max(120).optional(),
});
const discountDisableBody = z.strictObject({
  force: z.boolean().optional(),
  reason: z.string().max(120).optional(),
  requested_by: z.string().min(1).max(120).optional(),
});
const DISCOUNT_STATUS_FILTER = z.enum(DISCOUNT_CODE_STATUSES);

/** Constant-time Bearer check (sha256 of both sides, so lengths never leak through timing). */
export function bearerMatches(header: string | undefined, token: string): boolean {
  const m = /^Bearer ([\x21-\x7e]{1,512})$/.exec(header ?? '');
  const digest = (v: string) => createHash('sha256').update(v, 'utf8').digest();
  return timingSafeEqual(digest(m?.[1] ?? ''), digest(token)) && !!m;
}

export const ELEVENLABS_WEBHOOK_ROUTE = '/webhooks/elevenlabs/post-call';
export const PUBLIC_STATUS_ROUTE = '/public/web-agent/status';
export const PUBLIC_PAYMENT_STATUS_ROUTE = '/public/web-agent/payment-status';
export const PUBLIC_RESUME_ROUTE = '/public/web-agent/resume';
export const DEFAULT_PAYMENT_STATUS_RATE_PER_MINUTE = 60;
/** Per-IP brake on lookups of a cid that is not linked to a live lead (against enumeration). */
export const PUBLIC_CID_MISSES_PER_MINUTE = 20;
const PUBLIC_RESUME_MAX_BODY_BYTES = 512;
const resumeBody = z.strictObject({ cid: z.string().max(64) });
export const ANALYTICS_RELAY_ROUTE = '/public/analytics/event';
export const EMAIL_INBOUND_WEBHOOK_ROUTE = '/webhooks/email/resend';

/** Hostname of the Host header (port stripped). Null if missing or unparseable. */
export function requestHostname(req: IncomingMessage): string | null {
  const raw = req.headers.host;
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 253) return null;
  try {
    return new URL(`https://${raw}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export class BodyTooLarge extends Error {}

export function readRawBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] ?? '0');
    if (declared > limit) {
      reject(new BodyTooLarge());
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new BodyTooLarge());
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function json(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) {
  if (res.headersSent) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
    ...extra,
  });
  res.end(JSON.stringify(body));
}

/**
 * Client IP, used only as an in-memory rate-limit key. With `trustProxy`, the rightmost
 * X-Forwarded-For entry is the one our trusted proxy appended; earlier ones are client-supplied.
 */
export function clientIpOf(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    const last = (Array.isArray(xff) ? xff.at(-1) : xff)?.split(',').at(-1)?.trim();
    if (last && last.length <= 64) return last;
  }
  return req.socket.remoteAddress ?? 'unknown';
}

const CORRELATION_RE = WEB_CID_RE;

export function createHttpServer(deps: {
  services: Services;
  executor: ToolExecutor;
  authenticator: Authenticator;
  logger: Logger;
  options: HttpOptions;
}): Server {
  const { services, executor, authenticator, logger, options } = deps;
  const statusLimiter = options.publicStatus
    ? new RateLimiter(options.publicStatus.ratePerMinute, services.ctx.clock)
    : null;
  const paymentRate =
    options.publicStatus?.paymentStatusRatePerMinute ?? DEFAULT_PAYMENT_STATUS_RATE_PER_MINUTE;
  const paymentStatusLimiter = options.publicStatus ? new RateLimiter(paymentRate, services.ctx.clock) : null;
  const resumeLimiter = options.publicStatus ? new RateLimiter(paymentRate, services.ctx.clock) : null;
  const cidMissLimiter = options.publicStatus
    ? new RateLimiter(PUBLIC_CID_MISSES_PER_MINUTE, services.ctx.clock)
    : null;
  const rcReleaseCfg = options.rcRelease && services.rcRelease ? options.rcRelease : null;
  const rcReleaseLimiter = rcReleaseCfg
    ? new RateLimiter(rcReleaseCfg.ratePerMinute, services.ctx.clock)
    : null;
  const rcLimitsCfg = options.rcLimits && services.rc ? options.rcLimits : null;
  const rcLimitsLimiter = rcLimitsCfg ? new RateLimiter(rcLimitsCfg.ratePerMinute, services.ctx.clock) : null;
  const discountCfg = options.discountAdmin ?? null;
  const discountLimiter = discountCfg ? new RateLimiter(discountCfg.ratePerMinute, services.ctx.clock) : null;
  // "Mi cuenta" exists only when the portal is enabled (otherwise /cuenta is a plain 404).
  const portal = services.ctx.accounts?.portalEnabled ? createPortalHandler({ services, logger }) : null;

  function isPortalHost(req: IncomingMessage): boolean {
    const origin = services.ctx.accounts?.portalOrigin;
    if (!origin) return false;
    try {
      return requestHostname(req) === new URL(origin).hostname.toLowerCase();
    } catch {
      return false;
    }
  }

  async function handleMcp(req: IncomingMessage, res: ServerResponse) {
    const identity = await authenticator.authenticate(req.headers.authorization);
    if (!identity) {
      json(res, 401, { error: 'unauthenticated' }, { 'www-authenticate': 'Bearer' });
      return;
    }
    if (req.method !== 'POST') {
      // Stateless Streamable HTTP: no SSE resumption or sessions.
      json(res, 405, { error: 'method_not_allowed' }, { allow: 'POST' });
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse((await readRawBody(req, options.mcpMaxBodyBytes)).toString('utf8'));
    } catch (e) {
      json(res, e instanceof BodyTooLarge ? 413 : 400, {
        error: e instanceof BodyTooLarge ? 'payload_too_large' : 'invalid_json',
      });
      return;
    }
    const headerCid = req.headers['x-correlation-id'];
    const clientCid = typeof headerCid === 'string' && CORRELATION_RE.test(headerCid) ? headerCid : null;
    const base = clientCid ?? randomUUID();
    let n = 0;
    const server = createMcpServerForAgent(identity, executor, () => `${base}:${++n}`, clientCid);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  async function handleWebhook(req: IncomingMessage, res: ServerResponse) {
    if (req.method !== 'POST') {
      json(res, 405, { error: 'method_not_allowed' }, { allow: 'POST' });
      return;
    }
    let raw: Buffer;
    try {
      raw = await readRawBody(req, options.webhookMaxBodyBytes);
    } catch (e) {
      json(res, e instanceof BodyTooLarge ? 413 : 400, { error: 'bad_request' });
      return;
    }
    // Verify + persist only; processing happens asynchronously so we answer well within 10 s.
    const r = await services.paymentEvents.ingest({
      rawBody: raw,
      headers: req.headers,
      receivedAt: services.ctx.clock.now(),
    });
    if (!r.accepted) {
      json(res, 401, { ok: false });
      return;
    }
    json(res, 200, { ok: true, duplicate: r.duplicate });
    if (!r.duplicate) services.paymentEvents.kick();
  }

  async function handleWhatsApp(req: IncomingMessage, res: ServerResponse, url: URL) {
    const wa = services.whatsapp;
    if (!wa) return json(res, 404, { error: 'not_found' });
    if (req.method === 'GET') {
      // Meta subscription handshake: echo hub.challenge only for the right verify token.
      const challenge = url.searchParams.get('hub.challenge');
      const ok = wa.gateway.verifySubscription(
        url.searchParams.get('hub.mode'),
        url.searchParams.get('hub.verify_token'),
      );
      if (!ok || !challenge || challenge.length > 200 || !/^[A-Za-z0-9_-]+$/.test(challenge)) {
        logger.warn('whatsapp webhook verification refused');
        return json(res, 403, { error: 'forbidden' });
      }
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store',
      });
      res.end(challenge);
      return;
    }
    if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' }, { allow: 'GET, POST' });
    let raw: Buffer;
    try {
      raw = await readRawBody(req, options.whatsapp?.maxBodyBytes ?? options.webhookMaxBodyBytes);
    } catch (e) {
      return json(res, e instanceof BodyTooLarge ? 413 : 400, { error: 'bad_request' });
    }
    // Signature first (over the raw bytes); JSON is parsed only after it verifies. Then persist and
    // answer fast; processing happens asynchronously.
    const r = await wa.gateway.ingest({
      rawBody: raw,
      signature: req.headers['x-hub-signature-256'],
      receivedAt: services.ctx.clock.now(),
    });
    if (r.status !== 200) return json(res, r.status, { ok: false });
    json(res, 200, { ok: true });
    if (!r.duplicate) wa.gateway.kick();
  }

  async function handleElevenLabs(req: IncomingMessage, res: ServerResponse) {
    if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' }, { allow: 'POST' });
    let raw: Buffer;
    try {
      raw = await readRawBody(req, options.elevenlabs?.maxBodyBytes ?? options.webhookMaxBodyBytes);
    } catch (e) {
      return json(res, e instanceof BodyTooLarge ? 413 : 400, { error: 'bad_request' });
    }
    // HMAC over the raw bytes first; the body is parsed only after it verifies. No detail on failure.
    const r = await services.webConversations.ingestPostCall({
      rawBody: raw,
      signature: req.headers['elevenlabs-signature'],
    });
    if (r.status !== 200) return json(res, r.status, { ok: false });
    json(res, 200, { ok: true });
  }

  async function handleEmailInbound(req: IncomingMessage, res: ServerResponse) {
    if (!services.invoiceInbound.enabled) return json(res, 404, { error: 'not_found' });
    if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' }, { allow: 'POST' });
    let raw: Buffer;
    try {
      raw = await readRawBody(req, options.emailInbound?.maxBodyBytes ?? options.webhookMaxBodyBytes);
    } catch (e) {
      return json(res, e instanceof BodyTooLarge ? 413 : 400, { error: 'bad_request' });
    }
    // Svix signature over the raw bytes first; then persist and answer fast (processing is asynchronous).
    const r = await services.invoiceInbound.ingestWebhook({ rawBody: raw, headers: req.headers });
    if (r.status !== 200) return json(res, r.status, { ok: false });
    json(res, 200, { ok: true });
    if (r.queued) services.invoicing.kick();
  }

  function clientIp(req: IncomingMessage): string {
    return clientIpOf(req, options.publicStatus?.trustProxy ?? false);
  }

  /**
   * Origin allow-list and CORS preamble shared by the public widget routes. Returns the CORS headers to
   * add, or null when the response was already sent (403 for a foreign origin, 204 for a preflight).
   */
  function publicCors(
    req: IncomingMessage,
    res: ServerResponse,
    methods: string,
  ): Record<string, string> | null {
    const cfg = options.publicStatus;
    if (!cfg) return null;
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : null;
    const allowed =
      origin !== null && (cfg.allowedOrigins.includes(origin) || (cfg.originPattern?.test(origin) ?? false));
    if (origin !== null && !allowed) {
      json(res, 403, { error: 'forbidden' }, { vary: 'Origin' });
      return null;
    }
    const cors: Record<string, string> = allowed
      ? { 'access-control-allow-origin': origin as string, vary: 'Origin' }
      : { vary: 'Origin' };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        ...cors,
        'access-control-allow-methods': methods,
        ...(methods.includes('POST') ? { 'access-control-allow-headers': 'content-type' } : {}),
        'access-control-max-age': '600',
        'cache-control': 'no-store',
      });
      res.end();
      return null;
    }
    return cors;
  }

  async function handlePublicStatus(req: IncomingMessage, res: ServerResponse, url: URL) {
    if (!options.publicStatus || !statusLimiter) return json(res, 404, { error: 'not_found' });
    const cors = publicCors(req, res, 'GET, OPTIONS');
    if (!cors) return;
    if (req.method !== 'GET')
      return json(res, 405, { error: 'method_not_allowed' }, { ...cors, allow: 'GET, OPTIONS' });
    if (!statusLimiter.take(clientIp(req))) return json(res, 429, { error: 'rate_limited' }, cors);
    const sid = url.searchParams.get('sid');
    if (!sid || !WEB_SID_RE.test(sid)) return json(res, 400, { error: 'invalid_sid' }, cors);
    json(res, 200, await services.webConversations.status(sid), cors);
  }

  /** GET ?cid=<ElevenLabs conversation id>: status + domain of the recent purchase only (no oracle). */
  async function handlePublicPaymentStatus(req: IncomingMessage, res: ServerResponse, url: URL) {
    if (!options.publicStatus || !paymentStatusLimiter || !cidMissLimiter)
      return json(res, 404, { error: 'not_found' });
    const cors = publicCors(req, res, 'GET, OPTIONS');
    if (!cors) return;
    if (req.method !== 'GET')
      return json(res, 405, { error: 'method_not_allowed' }, { ...cors, allow: 'GET, OPTIONS' });
    const ip = clientIp(req);
    if (!paymentStatusLimiter.take(ip) || !cidMissLimiter.peek(ip))
      return json(res, 429, { error: 'rate_limited' }, cors);
    const cid = url.searchParams.get('cid');
    if (!cid || !WEB_CID_RE.test(cid)) {
      cidMissLimiter.take(ip);
      return json(res, 400, { error: 'invalid_cid' }, cors);
    }
    const r = await services.webConversations.paymentStatus(cid);
    if (!r.known) cidMissLimiter.take(ip);
    json(res, 200, r.view, cors);
  }

  /** POST {"cid"}: single-use handoff token for a recent purchase of the same browser, else {status:'none'}. */
  async function handlePublicResume(req: IncomingMessage, res: ServerResponse) {
    if (!options.publicStatus || !resumeLimiter || !cidMissLimiter)
      return json(res, 404, { error: 'not_found' });
    const cors = publicCors(req, res, 'POST, OPTIONS');
    if (!cors) return;
    if (req.method !== 'POST')
      return json(res, 405, { error: 'method_not_allowed' }, { ...cors, allow: 'POST, OPTIONS' });
    const ip = clientIp(req);
    if (!resumeLimiter.take(ip) || !cidMissLimiter.peek(ip))
      return json(res, 429, { error: 'rate_limited' }, cors);
    let cid: string;
    try {
      const raw = (await readRawBody(req, PUBLIC_RESUME_MAX_BODY_BYTES)).toString('utf8');
      cid = resumeBody.parse(JSON.parse(raw)).cid;
    } catch (e) {
      if (e instanceof BodyTooLarge) return json(res, 413, { error: 'payload_too_large' }, cors);
      cidMissLimiter.take(ip);
      return json(res, 400, { error: 'invalid_body' }, cors);
    }
    if (!WEB_CID_RE.test(cid)) {
      cidMissLimiter.take(ip);
      return json(res, 400, { error: 'invalid_cid' }, cors);
    }
    const r = await services.handoffs.createWebResumeLink(cid);
    if (r.status !== 'ok') cidMissLimiter.take(ip);
    json(res, 200, r, cors);
  }

  async function handleRcRelease(req: IncomingMessage, res: ServerResponse) {
    const release = services.rcRelease;
    if (!rcReleaseCfg || !rcReleaseLimiter || !release) return json(res, 404, { error: 'not_found' });
    if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' }, { allow: 'POST' });
    // Rate limit before authentication: also brakes token guessing.
    if (!rcReleaseLimiter.take(clientIpOf(req, rcReleaseCfg.trustProxy)))
      return json(res, 429, { error: 'rate_limited' });
    if (!bearerMatches(req.headers.authorization, rcReleaseCfg.token)) {
      logger.warn('rc release refused', { outcome: 'unauthenticated' });
      return json(res, 401, { error: 'unauthenticated' }, { 'www-authenticate': 'Bearer' });
    }
    let input: z.infer<typeof rcReleaseBody>;
    try {
      const raw = (await readRawBody(req, RC_RELEASE_MAX_BODY_BYTES)).toString('utf8').trim();
      input = rcReleaseBody.parse(raw === '' ? {} : JSON.parse(raw));
    } catch (e) {
      return json(res, e instanceof BodyTooLarge ? 413 : 400, {
        error: e instanceof BodyTooLarge ? 'payload_too_large' : 'invalid_body',
      });
    }
    const r = await release.releasePending({ dryRun: input.dry_run, maxOrders: input.max_orders });
    json(res, r.status === 'ok' ? 200 : 503, r);
  }

  /** GET/POST /admin/rc/limits and /admin/rc/fx-rate: own token, rate limit before auth, strict bodies. */
  async function handleRcAdmin(req: IncomingMessage, res: ServerResponse, kind: 'limits' | 'fx') {
    const rc = services.rc;
    if (!rcLimitsCfg || !rcLimitsLimiter || !rc) return json(res, 404, { error: 'not_found' });
    if (kind === 'fx' && !rc.limits.fxApplies) return json(res, 404, { error: 'not_found' });
    if (req.method !== 'GET' && req.method !== 'POST')
      return json(res, 405, { error: 'method_not_allowed' }, { allow: 'GET, POST' });
    if (!rcLimitsLimiter.take(clientIpOf(req, rcLimitsCfg.trustProxy)))
      return json(res, 429, { error: 'rate_limited' });
    if (!bearerMatches(req.headers.authorization, rcLimitsCfg.token)) {
      logger.warn('rc admin refused', { outcome: 'unauthenticated', event: kind });
      return json(res, 401, { error: 'unauthenticated' }, { 'www-authenticate': 'Bearer' });
    }
    try {
      if (req.method === 'GET')
        return json(
          res,
          200,
          kind === 'limits' ? await rc.limits.limitsView() : await rc.limits.fxRateView(),
        );
      let raw: unknown;
      try {
        const text = (await readRawBody(req, RC_ADMIN_MAX_BODY_BYTES)).toString('utf8');
        raw = JSON.parse(text);
      } catch (e) {
        return json(res, e instanceof BodyTooLarge ? 413 : 400, {
          error: e instanceof BodyTooLarge ? 'payload_too_large' : 'invalid_json',
        });
      }
      const schema = kind === 'limits' ? rcLimitsBody : rcFxBody;
      const parsed = schema.safeParse(raw);
      if (!parsed.success)
        return json(res, 400, {
          error: 'invalid_body',
          // Field names and issue codes only; values are never echoed.
          fields: parsed.error.issues.map((i) => `${i.path.join('.') || '(body)'}:${i.code}`).slice(0, 20),
        });
      let result: unknown;
      if (kind === 'limits') {
        const b = parsed.data as z.infer<typeof rcLimitsBody>;
        result = await rc.limits.setLimits({
          ...(b.max_order_usd !== undefined ? { orderUsd: b.max_order_usd } : {}),
          ...(b.max_day_usd !== undefined ? { dayUsd: b.max_day_usd } : {}),
          ...(b.effective_until !== undefined ? { effectiveUntil: b.effective_until } : {}),
          reason: b.reason,
          requestedBy: b.requested_by,
          ...(b.request_id !== undefined ? { requestId: b.request_id } : {}),
          dryRun: b.dry_run ?? false,
          actor: 'admin_endpoint',
        });
      } else {
        const b = parsed.data as z.infer<typeof rcFxBody>;
        result = await rc.limits.setFx({
          currencyPair: b.currency_pair,
          rate: b.rate,
          sourceUrl: b.source_url,
          rateDate: b.rate_date,
          reason: b.reason,
          requestedBy: b.requested_by,
          ...(b.request_id !== undefined ? { requestId: b.request_id } : {}),
          dryRun: b.dry_run ?? false,
          force: b.force ?? false,
          actor: 'admin_endpoint',
        });
      }
      // Notifications run detached (never delay or roll back the change).
      return json(res, 200, result);
    } catch (e) {
      if (e instanceof RcAdminError) {
        logger.info('rc admin change refused', { event: kind, errorCode: e.code });
        return json(res, e.status, { error: e.code, message: e.message });
      }
      throw e;
    }
  }

  /**
   * One-time discount codes admin: own token, rate limit before auth, strict bodies, values never echoed or logged.
   *   GET  /admin/discount-codes[?status=active|reserved|used|disabled&limit=N]   list
   *   POST /admin/discount-codes                                                  create (409 on duplicate)
   *   GET  /admin/discount-codes/<id or code>                                     one code + its audit trail
   *   POST /admin/discount-codes/<id or code>/disable [{"force":true}|?force=true] disable (never a used code)
   */
  async function handleDiscountAdmin(req: IncomingMessage, res: ServerResponse, url: URL) {
    if (!discountCfg || !discountLimiter) return json(res, 404, { error: 'not_found' });
    if (!discountLimiter.take(clientIpOf(req, discountCfg.trustProxy)))
      return json(res, 429, { error: 'rate_limited' });
    if (!bearerMatches(req.headers.authorization, discountCfg.token)) {
      logger.warn('discount admin refused', { outcome: 'unauthenticated' });
      return json(res, 401, { error: 'unauthenticated' }, { 'www-authenticate': 'Bearer' });
    }
    const parts = url.pathname.slice(DISCOUNT_ADMIN_ROUTE.length).split('/').filter(Boolean);
    const svc = services.discountCodes;
    const readJson = async (): Promise<{ ok: true; value: unknown } | { ok: false }> => {
      try {
        const text = (await readRawBody(req, DISCOUNT_ADMIN_MAX_BODY_BYTES)).toString('utf8').trim();
        return { ok: true, value: text === '' ? {} : JSON.parse(text) };
      } catch (e) {
        json(res, e instanceof BodyTooLarge ? 413 : 400, {
          error: e instanceof BodyTooLarge ? 'payload_too_large' : 'invalid_json',
        });
        return { ok: false };
      }
    };
    // Field names and issue codes only; values are never echoed.
    const invalid = (issues: z.core.$ZodIssue[]) =>
      json(res, 400, {
        error: 'invalid_body',
        fields: issues.map((i) => `${i.path.join('.') || '(body)'}:${i.code}`).slice(0, 20),
      });
    try {
      if (parts.length === 0 && req.method === 'GET') {
        const status = url.searchParams.get('status');
        const parsedStatus = status === null ? null : DISCOUNT_STATUS_FILTER.safeParse(status);
        if (parsedStatus && !parsedStatus.success) return json(res, 400, { error: 'invalid_status' });
        const limit = Number(url.searchParams.get('limit') ?? '100');
        return json(
          res,
          200,
          await svc.list({
            ...(parsedStatus?.success ? { status: parsedStatus.data } : {}),
            limit: Number.isSafeInteger(limit) ? limit : 100,
          }),
        );
      }
      if (parts.length === 0 && req.method === 'POST') {
        const body = await readJson();
        if (!body.ok) return;
        const parsed = discountCreateBody.safeParse(body.value);
        if (!parsed.success) return invalid(parsed.error.issues);
        const b = parsed.data;
        let finalAmountMinor: number;
        try {
          finalAmountMinor = decimalToMinor(b.final_total_bs);
        } catch {
          return json(res, 400, { error: 'invalid_body', fields: ['final_total_bs:invalid_format'] });
        }
        const created = await svc.create({
          code: b.code,
          ...(b.product_type ? { productType: b.product_type } : {}),
          planSku: b.plan,
          termMonths: b.term_months,
          seats: b.seats,
          finalAmountMinor,
          note: b.note ?? null,
          actor: b.created_by ?? 'admin_endpoint',
        });
        return json(res, 201, created);
      }
      if (parts.length === 1 && req.method === 'GET')
        return json(res, 200, await svc.get(decodeURIComponent(parts[0] as string)));
      if (parts.length === 2 && parts[1] === 'disable' && req.method === 'POST') {
        const body = await readJson();
        if (!body.ok) return;
        const parsed = discountDisableBody.safeParse(body.value);
        if (!parsed.success) return invalid(parsed.error.issues);
        const force = parsed.data.force === true || url.searchParams.get('force') === 'true';
        return json(
          res,
          200,
          await svc.disable(decodeURIComponent(parts[0] as string), {
            force,
            actor: parsed.data.requested_by ?? 'admin_endpoint',
            reason: parsed.data.reason ?? null,
          }),
        );
      }
      const known = parts.length <= 1 || (parts.length === 2 && parts[1] === 'disable');
      return known
        ? json(
            res,
            405,
            { error: 'method_not_allowed' },
            { allow: parts.length === 0 ? 'GET, POST' : parts.length === 1 ? 'GET' : 'POST' },
          )
        : json(res, 404, { error: 'not_found' });
    } catch (e) {
      if (e instanceof DiscountAdminError) {
        logger.info('discount admin refused', { errorCode: e.code });
        return json(res, e.status, { error: e.code, message: e.message, ...(e.details ?? {}) });
      }
      // Never let the path (it may hold a code value) reach the generic error log line.
      logger.error('discount admin failed', { err: e });
      return json(res, 500, { error: 'internal' });
    }
  }

  return createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const route = url.pathname;
    const run = async () => {
      if (route === '/healthz') return json(res, 200, { ok: true });
      if (route === '/mcp') return handleMcp(req, res);
      if (route === options.webhookPath) return handleWebhook(req, res);
      if (options.whatsapp && route === options.whatsapp.path) return handleWhatsApp(req, res, url);
      if (options.elevenlabs && route === ELEVENLABS_WEBHOOK_ROUTE) return handleElevenLabs(req, res);
      if (options.publicStatus && route === PUBLIC_STATUS_ROUTE) return handlePublicStatus(req, res, url);
      if (options.publicStatus && route === PUBLIC_PAYMENT_STATUS_ROUTE)
        return handlePublicPaymentStatus(req, res, url);
      if (options.publicStatus && route === PUBLIC_RESUME_ROUTE) return handlePublicResume(req, res);
      if (options.emailInbound && route === EMAIL_INBOUND_WEBHOOK_ROUTE) return handleEmailInbound(req, res);
      if (options.analyticsRelay && route === ANALYTICS_RELAY_ROUTE)
        return options.analyticsRelay.handle(req, res);
      if (route === RC_RELEASE_ROUTE) return handleRcRelease(req, res);
      if (route === RC_LIMITS_ROUTE) return handleRcAdmin(req, res, 'limits');
      if (route === RC_FX_ROUTE) return handleRcAdmin(req, res, 'fx');
      if (route === DISCOUNT_ADMIN_ROUTE || route.startsWith(`${DISCOUNT_ADMIN_ROUTE}/`))
        return handleDiscountAdmin(req, res, url);
      if (portal && (route === '/cuenta' || route.startsWith('/cuenta/'))) return portal(req, res, url);
      // Only the portal origin: api.example.com/ must stay 404. GET/HEAD only.
      if (portal && route === '/' && (req.method === 'GET' || req.method === 'HEAD') && isPortalHost(req)) {
        res.writeHead(302, { location: '/cuenta', 'cache-control': 'no-store' });
        res.end();
        return;
      }
      return json(res, 404, { error: 'not_found' });
    };
    run().catch((err: unknown) => {
      logger.error('http handler failed', { route, err });
      json(res, 500, { error: 'internal' });
    });
  });
}
