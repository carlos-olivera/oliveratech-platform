import { chmodSync, readFileSync, rmSync } from 'node:fs';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';

/**
 * Model-endpoint-only forwarder (T3). The ONLY component that holds the real model key (from its own env)
 * and the only one with a route out. Reached by the sandbox through a unix socket (no IP route between the
 * sandbox namespace and this container). Accepts only POST /v1/responses and /v1/chat/completions with the
 * per-run token, allow-listed models, clamped output tokens, and a hard USD cap per run.
 */
export interface GatewayConfig {
  token: string;
  upstream: string;
  models: string[];
  usdCap: number;
  maxOutputTokens: number;
  maxBodyBytes: number;
  /** USD per 1M tokens: { model: [input, output] }. */
  prices: Record<string, [number, number]>;
}

export const DEFAULT_PRICES: Record<string, [number, number]> = {
  'gpt-5.4-mini': [1.0, 6.0],
  'gpt-5.4-nano': [0.25, 2.0],
};

export function configFromEnv(env: NodeJS.ProcessEnv): GatewayConfig {
  return {
    token: env.E2E_LLM_GATEWAY_TOKEN ?? '',
    upstream: env.E2E_LLM_UPSTREAM ?? 'https://api.openai.com',
    models: (env.E2E_LLM_MODELS ?? 'gpt-5.4-mini,gpt-5.4-nano')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    usdCap: Number(env.E2E_LLM_USD_CAP ?? '2'),
    maxOutputTokens: Number(env.E2E_LLM_MAX_OUTPUT_TOKENS ?? '1024'),
    maxBodyBytes: Number(env.E2E_LLM_MAX_BODY_BYTES ?? 1024 * 1024),
    prices: env.E2E_LLM_PRICES_JSON
      ? (JSON.parse(env.E2E_LLM_PRICES_JSON) as Record<string, [number, number]>)
      : DEFAULT_PRICES,
  };
}

export type Decision =
  { ok: true; body: Record<string, unknown> } | { ok: false; status: number; error: string };

/** Pure request check (unit-tested in the dry run). */
export function checkRequest(
  cfg: GatewayConfig,
  spent: number,
  method: string,
  path: string,
  auth: string | undefined,
  body: unknown,
): Decision {
  if (method !== 'POST' || !['/v1/responses', '/v1/chat/completions'].includes(path))
    return { ok: false, status: 404, error: 'route not allowed' };
  if (!cfg.token || auth !== `Bearer ${cfg.token}`)
    return { ok: false, status: 401, error: 'bad gateway token' };
  if (spent >= cfg.usdCap) return { ok: false, status: 429, error: 'run USD cap reached' };
  const b = (body && typeof body === 'object' ? { ...(body as Record<string, unknown>) } : null) as Record<
    string,
    unknown
  > | null;
  if (!b || typeof b.model !== 'string' || !cfg.models.includes(b.model))
    return { ok: false, status: 403, error: 'model not allowed' };
  if (!cfg.prices[b.model]) return { ok: false, status: 403, error: 'model has no price entry' };
  // A limit that is not a positive number would serialise as null (= no limit upstream): refused.
  for (const k of ['max_tokens', 'max_completion_tokens', 'max_output_tokens']) {
    if (b[k] === undefined || b[k] === null) continue;
    const n = typeof b[k] === 'number' ? (b[k] as number) : Number.NaN;
    if (!Number.isFinite(n) || n < 1) return { ok: false, status: 400, error: `invalid ${k}` };
    b[k] = Math.min(Math.floor(n), cfg.maxOutputTokens);
  }
  if (path === '/v1/responses')
    b.max_output_tokens = Math.min(Number(b.max_output_tokens ?? cfg.maxOutputTokens), cfg.maxOutputTokens);
  else {
    // gpt-5.x chat refuses max_tokens: fold it into max_completion_tokens and never forward it.
    b.max_completion_tokens = Math.min(
      Number(b.max_completion_tokens ?? b.max_tokens ?? cfg.maxOutputTokens),
      cfg.maxOutputTokens,
    );
    delete b.max_tokens;
  }
  return { ok: true, body: b };
}

/** USD cost of a response from its usage block (chat: prompt/completion; responses: input/output). */
export function costOf(cfg: GatewayConfig, model: string, text: string): number {
  const [inP, outP] = cfg.prices[model] ?? [0, 0];
  let input = 0;
  let output = 0;
  for (const m of text.matchAll(/"(prompt_tokens|input_tokens)"\s*:\s*(\d+)/g))
    input = Math.max(input, Number(m[2]));
  for (const m of text.matchAll(/"(completion_tokens|output_tokens)"\s*:\s*(\d+)/g))
    output = Math.max(output, Number(m[2]));
  return (input * inP + output * outP) / 1_000_000;
}

export interface GatewayFiles {
  socket: string;
  key: string | Buffer;
  cert: string | Buffer;
}

/** HTTPS on a unix socket (mode 0666: reachable by the bridge, the host driver and nothing else that cannot
 * already reach the socket directory). Exported for the offline dry-run check. */
export function startGateway(cfg: GatewayConfig, upstreamKey: string, files: GatewayFiles): Promise<Server> {
  let spent = 0;
  rmSync(files.socket, { force: true });
  const server = createHttpsServer(
    { key: files.key, cert: files.cert },
    (req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (c: Buffer) => {
        size += c.length;
        if (size > cfg.maxBodyBytes) {
          res.writeHead(413).end();
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        if (size > cfg.maxBodyBytes) return;
        void (async () => {
          let body: unknown;
          try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            body = null;
          }
          const d = checkRequest(
            cfg,
            spent,
            req.method ?? '',
            (req.url ?? '').split('?')[0] ?? '',
            req.headers.authorization,
            body,
          );
          if (!d.ok) {
            res.writeHead(d.status, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: d.error } }));
            return;
          }
          const up = await fetch(`${cfg.upstream}${(req.url ?? '').split('?')[0]}`, {
            method: 'POST',
            headers: { authorization: `Bearer ${upstreamKey}`, 'content-type': 'application/json' },
            body: JSON.stringify(d.body),
            redirect: 'error',
            signal: AbortSignal.timeout(120_000),
          });
          const text = await up.text();
          spent += costOf(cfg, String(d.body.model), text);
          console.error(
            JSON.stringify({
              path: req.url,
              model: d.body.model,
              status: up.status,
              spentUsd: Number(spent.toFixed(4)),
            }),
          );
          res.writeHead(up.status, { 'content-type': up.headers.get('content-type') ?? 'application/json' });
          res.end(text);
        })().catch(() => {
          res.writeHead(502);
          res.end();
        });
      });
    },
  );
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(files.socket, () => {
      chmodSync(files.socket, 0o666);
      resolve(server);
    });
  });
}

function serve() {
  const cfg = configFromEnv(process.env);
  const key = process.env.OT_OPENAI_API_KEY ?? '';
  if (!key || !cfg.token) {
    console.error('llm-gateway: OT_OPENAI_API_KEY and E2E_LLM_GATEWAY_TOKEN are required');
    process.exit(2);
  }
  const socket = process.env.E2E_LLM_GATEWAY_SOCKET ?? '/sockets/llm.sock';
  void startGateway(cfg, key, {
    socket,
    key: readFileSync('/e2e/pki/llm-gateway.key'),
    cert: readFileSync('/e2e/pki/llm-gateway.crt'),
  }).then(() =>
    console.error(`llm-gateway on ${socket}, cap USD ${cfg.usdCap}, models ${cfg.models.join(',')}`),
  );
}

if (process.argv[2] === 'serve') serve();
