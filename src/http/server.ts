import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Services } from '../application/services.js';
import type { Authenticator } from '../mcp/auth.js';
import type { ToolExecutor } from '../mcp/executor.js';
import { createMcpServerForAgent } from '../mcp/server.js';
import type { Logger } from '../observability/logger.js';

export interface HttpOptions {
  mcpMaxBodyBytes: number;
  webhookMaxBodyBytes: number;
  webhookPath: string;
}

class BodyTooLarge extends Error {}

function readRawBody(req: IncomingMessage, limit: number): Promise<Buffer> {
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

function json(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) {
  if (res.headersSent) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
    ...extra,
  });
  res.end(JSON.stringify(body));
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
    const base = typeof headerCid === 'string' && CORRELATION_RE.test(headerCid) ? headerCid : randomUUID();
    let n = 0;
    const server = createMcpServerForAgent(identity, executor, () => `${base}:${++n}`);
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

  return createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const route = url.pathname;
    const run = async () => {
      if (route === '/healthz') return json(res, 200, { ok: true });
      if (route === '/mcp') return handleMcp(req, res);
      if (route === options.webhookPath) return handleWebhook(req, res);
      return json(res, 404, { error: 'not_found' });
    };
    run().catch((err: unknown) => {
      logger.error('http handler failed', { route, err });
      json(res, 500, { error: 'internal' });
    });
  });
}
