import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { WEB_SID_RE } from '../application/web-conversation-service.js';
import type { Services } from '../application/services.js';
import { RateLimiter } from '../domain/rate-limit.js';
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
    /** Take the client IP from the last X-Forwarded-For entry (set by our trusted proxy). */
    trustProxy: boolean;
  } | null;
  /** Public landing analytics relay (POST ANALYTICS_RELAY_ROUTE); null/absent = route does not exist. */
  analyticsRelay?: AnalyticsRelay | null;
  /** Resend Inbound webhook (POST EMAIL_INBOUND_WEBHOOK_ROUTE); null/absent = route does not exist. */
  emailInbound?: { maxBodyBytes: number } | null;
}

export const ELEVENLABS_WEBHOOK_ROUTE = '/webhooks/elevenlabs/post-call';
export const PUBLIC_STATUS_ROUTE = '/public/web-agent/status';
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

const CORRELATION_RE = /^[A-Za-z0-9_-]{8,64}$/;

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

  async function handlePublicStatus(req: IncomingMessage, res: ServerResponse, url: URL) {
    const cfg = options.publicStatus;
    if (!cfg || !statusLimiter) return json(res, 404, { error: 'not_found' });
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : null;
    const allowed =
      origin !== null && (cfg.allowedOrigins.includes(origin) || (cfg.originPattern?.test(origin) ?? false));
    if (origin !== null && !allowed) return json(res, 403, { error: 'forbidden' }, { vary: 'Origin' });
    const cors: Record<string, string> = allowed
      ? { 'access-control-allow-origin': origin as string, vary: 'Origin' }
      : { vary: 'Origin' };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        ...cors,
        'access-control-allow-methods': 'GET, OPTIONS',
        'access-control-max-age': '600',
        'cache-control': 'no-store',
      });
      res.end();
      return;
    }
    if (req.method !== 'GET')
      return json(res, 405, { error: 'method_not_allowed' }, { ...cors, allow: 'GET, OPTIONS' });
    if (!statusLimiter.take(clientIp(req))) return json(res, 429, { error: 'rate_limited' }, cors);
    const sid = url.searchParams.get('sid');
    if (!sid || !WEB_SID_RE.test(sid)) return json(res, 400, { error: 'invalid_sid' }, cors);
    json(res, 200, await services.webConversations.status(sid), cors);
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
      if (options.emailInbound && route === EMAIL_INBOUND_WEBHOOK_ROUTE) return handleEmailInbound(req, res);
      if (options.analyticsRelay && route === ANALYTICS_RELAY_ROUTE)
        return options.analyticsRelay.handle(req, res);
      if (portal && (route === '/cuenta' || route.startsWith('/cuenta/'))) return portal(req, res, url);
      // Only the portal origin: api.oliveratech.com/ must stay 404. GET/HEAD only.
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
