import { chmodSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

/**
 * Path-filtering gate between the public quick tunnel (cloudflared, outside the sandbox namespace) and the
 * sandbox edge. Listens on a unix socket in a directory shared with the tunnel container only. Forwards ONLY `POST /mcp`
 * with the exact per-run bearer, a streamed body limit (chunked bodies included) and a per-minute cap;
 * preserves X-Correlation-Id. Worst case of a leaked URL + token: MCP calls into a sandbox of simulators.
 */
export function allowed(method: string, path: string, auth: string | undefined, token: string): number {
  if (method !== 'POST' || path !== '/mcp') return 404;
  if (!token || auth !== `Bearer ${token}`) return 401;
  return 0;
}

function serve() {
  const token = process.env.E2E_MCP_GATE_TOKEN ?? '';
  const target = process.env.E2E_MCP_TARGET ?? 'https://api.sandbox.test/mcp';
  const maxBytes = Number(process.env.MCP_MAX_BODY_BYTES ?? 256 * 1024);
  const perMinute = Number(process.env.E2E_MCP_GATE_PER_MINUTE ?? 120);
  const socket = process.env.E2E_MCP_GATE_SOCKET ?? '/sockets/mcp.sock';
  const hits: number[] = [];
  rmSync(socket, { force: true });
  createServer((req: IncomingMessage, res: ServerResponse) => {
    const deny = allowed(
      req.method ?? '',
      (req.url ?? '').split('?')[0] ?? '',
      req.headers.authorization,
      token,
    );
    const now = Date.now();
    while (hits.length && now - (hits[0] as number) > 60_000) hits.shift();
    if (deny || hits.length >= perMinute) {
      res.writeHead(deny || 429).end();
      req.resume();
      return;
    }
    hits.push(now);
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > maxBytes) {
        res.writeHead(413).end();
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (size > maxBytes) return;
      const headers: Record<string, string> = {};
      for (const h of [
        'authorization',
        'content-type',
        'accept',
        'mcp-protocol-version',
        'x-correlation-id',
      ]) {
        const v = req.headers[h];
        if (typeof v === 'string') headers[h] = v;
      }
      fetch(target, {
        method: 'POST',
        headers,
        body: Buffer.concat(chunks),
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      })
        .then(async (up) => {
          res.writeHead(up.status, { 'content-type': up.headers.get('content-type') ?? 'application/json' });
          res.end(Buffer.from(await up.arrayBuffer()));
        })
        .catch(() => res.writeHead(502).end());
    });
  }).listen(socket, () => {
    // The tunnel container runs as another uid (cloudflared: 65532): connecting needs write permission.
    chmodSync(socket, 0o666);
    console.error(`mcp-gate on ${socket} → ${target}`);
  });
}

if (process.argv[2] === 'serve') serve();
