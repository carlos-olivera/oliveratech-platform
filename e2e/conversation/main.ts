/**
 * T3 conversation tier — `pnpm e2e:conversation [--dry-run] [--personas P-HAPPY,P-XFER] [--runs 3]`.
 *
 * --dry-run (no keys, no network): validates everything that can be validated offline — the ElevenLabs
 * sandbox-copy plan and its `ot-e2e-` name guard, the personas and their invariants, the orchestrator
 * environment against the production names, the llm-gateway model allow-list / USD cap / token clamp, the
 * MCP gate, and the conversation compose overlay — and writes e2e/out/conversation-dry-run.json.
 *
 * A real run needs, in the OPERATOR's shell only: ELEVENLABS_API_KEY, ELEVENLABS_LIVE_AGENT_ID and
 * OT_OPENAI_API_KEY (passed to the llm-gateway container only), plus a sandbox kept up by
 * `E2E_KEEP=1 pnpm e2e` (E2E_RUN_DIR of that run). It refuses hosting-platform credentials in the shell.
 * Optional: E2E_COMPOSE_EXTRA (an extra compose file, e.g. host networking for llm-gateway/tunnel on hosts
 * whose bridges have no route out) and E2E_TUNNEL_URL (public https URL of a named tunnel; skips the quick
 * tunnel). See docs/testing/e2e-runbook.md.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { assertSandboxName, buildPlan, ElevenLabsSandbox, SandboxNameError } from './elevenlabs-sandbox.js';
import { bsAmountsMinor, factsSql, INVARIANTS, type RunFacts, type ToolCall } from './invariants.js';
import { checkRequest, configFromEnv, costOf, startGateway } from './llm-gateway.js';
import { allowed } from './mcp-gate.js';
import { type GatewayRoute, personaReply } from './persona.js';
import { fillPlaceholders, PERSONAS, PLACEHOLDERS, type Persona, placeholdersOf } from './personas.js';
import { openTextConversation } from './text-ws.js';
import { deliveredTo } from './wa-outbound.js';

const E2E = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = resolve(E2E, '..');
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const arg = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const selected = (arg('--personas') ?? PERSONAS.map((p) => p.id).join(',')).split(',');
const runs = Number(arg('--runs') ?? '3');
const runId = `t3-${new Date()
  .toISOString()
  .replace(/[-:.TZ]/g, '')
  .slice(0, 14)}-${randomBytes(2).toString('hex')}`;

interface Check {
  name: string;
  ok: boolean;
  detail?: unknown;
}

/** Environment of every docker compose call: only what compose needs (plus a non-default Docker endpoint). */
function dockerEnv(extra: Record<string, string>): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
    ...(process.env.DOCKER_CONFIG ? { DOCKER_CONFIG: process.env.DOCKER_CONFIG } : {}),
    ...extra,
  };
}

/** Host side of the persona: the llm-gateway's unix socket in the run dir, TLS checked against the run CA. */
function hostGatewayRoute(runDir: string): GatewayRoute {
  return {
    socketPath: join(runDir, 'sockets', 'llm', 'llm.sock'),
    ca: readFileSync(join(runDir, 'pki', 'ca.crt')),
  };
}

/** Socket directories: one per pair of services; the parent stays private to the operator. */
function prepareSockets(runDir: string) {
  mkdirSync(join(runDir, 'sockets'), { recursive: true });
  chmodSync(join(runDir, 'sockets'), 0o700);
  for (const d of ['llm', 'mcp']) {
    mkdirSync(join(runDir, 'sockets', d), { recursive: true });
    // Written by uid 1000 in the containers, which need not be the operator's uid.
    chmodSync(join(runDir, 'sockets', d), 0o777);
  }
}

function names(file: string) {
  return readFileSync(file, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
}
function envKeys(file: string) {
  return names(file).map((l) => l.split('=')[0] as string);
}

async function dryRunChecks(): Promise<Check[]> {
  const c: Check[] = [];
  const push = (name: string, ok: boolean, detail?: unknown) =>
    c.push({ name, ok, ...(detail !== undefined ? { detail } : {}) });

  // 1. ElevenLabs sandbox copy: names guarded, live MCP entry mirrored.
  const plan = buildPlan({ runId, mcpUrl: 'https://<quick-tunnel>.trycloudflare.com/mcp', live: null });
  push(
    'sandbox agent and MCP entry names start with ot-e2e-',
    plan.agentName.startsWith('ot-e2e-') && plan.mcpServerName.startsWith('ot-e2e-'),
    plan,
  );
  let refused = 0;
  for (const bad of ['Olivera Tech web', 'ot-e2', '', 'live-agent']) {
    try {
      assertSandboxName('agent', bad);
    } catch (e) {
      if (e instanceof SandboxNameError) refused++;
    }
  }
  push('writes to any non ot-e2e- resource are refused', refused === 4);
  push(
    'MCP headers mirror the live entry (Authorization secret + X-Correlation-Id = conversation id)',
    plan.mcpHeaders['X-Correlation-Id'] === '{{system__conversation_id}}' &&
      'Authorization' in plan.mcpHeaders,
  );
  push(
    'same tool approval and timeout as live (auto_approve_all, 20 s)',
    plan.approvalPolicy === 'auto_approve_all' && plan.responseTimeoutSecs === 20,
  );

  // 2. Personas and invariants.
  const unknown = PERSONAS.flatMap((p) => [...p.hard, ...p.soft]).filter((i) => !INVARIANTS[i]);
  push('every persona invariant is implemented', unknown.length === 0, unknown);
  const unfilled = PERSONAS.flatMap((p) =>
    placeholdersOf(p)
      .filter((k) => !(PLACEHOLDERS[p.precondition ?? 'always'] as readonly string[]).includes(k))
      .map((k) => `${p.id}:{${k}}`),
  );
  push(
    'every persona placeholder is filled by the driver or its precondition',
    unfilled.length === 0,
    unfilled,
  );
  push(
    'selected personas exist',
    selected.every((s) => PERSONAS.some((p) => p.id === s)),
    selected,
  );

  // 3. Orchestrator environment vs production names (generated: model key = gateway token, MCP tokens).
  const prod = names(join(E2E, 'config', 'agents-production-env-names.txt'));
  const keys = new Set([
    ...envKeys(join(E2E, 'config', 'agents.sandbox.env')),
    'OPENAI_API_KEY',
    ...prod.filter((n) => n.startsWith('OT_MCP_TOKEN_')),
  ]);
  push(
    'orchestrator env == production names',
    prod.every((n) => keys.has(n)) && [...keys].every((k) => prod.includes(k)),
    { missing: prod.filter((n) => !keys.has(n)) },
  );
  push(
    'ad spend cap stays 0',
    readFileSync(join(E2E, 'config', 'agents.sandbox.env'), 'utf8').includes('OT_AD_SPEND_CAP_USD=0'),
  );

  // 4. llm-gateway policy (pure functions; no key, no network).
  const cfg = { ...configFromEnv({ E2E_LLM_GATEWAY_TOKEN: 'tok', E2E_LLM_USD_CAP: '1' }) };
  const ok = checkRequest(cfg, 0, 'POST', '/v1/responses', 'Bearer tok', {
    model: 'gpt-5.4-mini',
    input: 'x',
    max_output_tokens: 99_999,
  });
  push(
    'gateway: allow-listed model passes with clamped output tokens',
    ok.ok && (ok as { body: Record<string, unknown> }).body.max_output_tokens === cfg.maxOutputTokens,
  );
  const chat = checkRequest(cfg, 0, 'POST', '/v1/chat/completions', 'Bearer tok', {
    model: 'gpt-5.4-mini',
    messages: [],
    max_tokens: 99_999,
  });
  const chatBody = chat.ok ? (chat as { body: Record<string, unknown> }).body : {};
  push(
    'gateway: chat max_tokens folded into a clamped max_completion_tokens (never forwarded)',
    chat.ok && !('max_tokens' in chatBody) && chatBody.max_completion_tokens === cfg.maxOutputTokens,
    { body: chatBody },
  );
  push(
    'gateway: other model refused',
    !checkRequest(cfg, 0, 'POST', '/v1/responses', 'Bearer tok', { model: 'gpt-5.5' }).ok,
  );
  push(
    'gateway: wrong token refused',
    !checkRequest(cfg, 0, 'POST', '/v1/responses', 'Bearer x', { model: 'gpt-5.4-mini' }).ok,
  );
  push('gateway: other endpoints refused', !checkRequest(cfg, 0, 'GET', '/v1/models', 'Bearer tok', {}).ok);
  push(
    'gateway: USD cap enforced',
    !checkRequest(cfg, 1, 'POST', '/v1/responses', 'Bearer tok', { model: 'gpt-5.4-mini' }).ok,
  );
  push(
    'gateway: a non-numeric token limit is refused (never forwarded as "no limit")',
    !checkRequest(cfg, 0, 'POST', '/v1/responses', 'Bearer tok', {
      model: 'gpt-5.4-mini',
      max_output_tokens: 'abc',
    }).ok,
  );
  push(
    'gateway: cost from usage',
    Math.abs(costOf(cfg, 'gpt-5.4-mini', '{"usage":{"input_tokens":1000000,"output_tokens":0}}') - 1) < 1e-9,
  );

  // 5. MCP gate.
  push(
    'mcp-gate: only POST /mcp with the run token',
    allowed('POST', '/mcp', 'Bearer t', 't') === 0 &&
      allowed('GET', '/mcp', 'Bearer t', 't') === 404 &&
      allowed('POST', '/admin/rc/limits', 'Bearer t', 't') === 404 &&
      allowed('POST', '/mcp', 'Bearer x', 't') === 401,
  );

  // 5a. Quick-tunnel log classification (the 429 line is the one cloudflared printed on a rate-limited box).
  const limited = tunnelState(
    'quick tunnel provisioning failed with status 429: [10000] Tunnelstore request failed',
  );
  push(
    'tunnel: a trycloudflare rate limit (HTTP 429) is reported as such, with the fallbacks',
    !!limited &&
      'error' in limited &&
      /429/.test(limited.error) &&
      /named Cloudflare tunnel/.test(limited.error),
  );
  push(
    'tunnel: the quick tunnel URL is found in the log',
    JSON.stringify(tunnelState('INF |  https://abc-def.trycloudflare.com  |')) ===
      '{"url":"https://abc-def.trycloudflare.com"}',
  );

  // 5b. Invariants never pass on an empty ledger / without database evidence.
  const noFacts: RunFacts = { orders: [] };
  const emptyCtx = { transcript: [], domain: 'x.ejemplo-e2e.test', facts: noFacts };
  const vacuous = Object.entries(INVARIANTS)
    .filter(([k]) => k !== 'turns_le_16')
    .filter(([, f]) => f([], emptyCtx))
    .map(([k]) => k);
  push('no ledger invariant holds on an empty tool ledger', vacuous.length === 0, vacuous);
  push(
    'Bs amounts are parsed in both decimal styles',
    JSON.stringify(bsAmountsMinor('Bs 1.668,00 o Bs139.50 o Bs. 139')) === '[166800,13950,13900]',
  );
  // 5b'. WhatsApp handoff: the link counts only when Graph accepted it; the invariants read ledger + transcript.
  const route = 'POST /:version/:phoneNumberId/messages';
  const url = `https://www.sandbox.test/?h=${'A'.repeat(43)}`;
  const copy = `Para cotizar y confirmar tus datos con seguridad, sigue aquí: ${url} (el enlace es personal, vale 24 horas y se usa una vez).`;
  const delivered = deliveredTo(
    [
      { seq: 3, route, status: 200, keys: { to: '1' }, body: { type: 'text', text: { body: 'segundo' } } },
      { seq: 1, route, status: 200, keys: { to: '1' }, body: { type: 'text', text: { body: copy } } },
      { seq: 2, route, status: 503, keys: { to: '1' }, body: { type: 'text', text: { body: 'no llegó' } } },
      { seq: 4, route, status: 200, keys: { to: '2' }, body: { type: 'text', text: { body: 'otro' } } },
      {
        seq: 5,
        route,
        status: 200,
        keys: { to: '1' },
        body: {
          type: 'template',
          template: {
            name: 'charge_qr_link',
            components: [{ type: 'body', parameters: [{ text: 'https://q' }] }],
          },
        },
      },
    ],
    '1',
  );
  push(
    'WhatsApp transcript = what Graph accepted for the run number, in order, template parameters included',
    JSON.stringify(delivered) === JSON.stringify([copy, 'segundo', '[template charge_qr_link] https://q']),
    delivered,
  );
  const at = new Date(0).toISOString();
  const linkCall = { tool: 'create_handoff_link', outcome: 'ok', errorCode: null, at };
  const quoteCall = { tool: 'create_quote', outcome: 'ok', errorCode: null, at };
  const waCtx = (texts: string[]) => ({
    ...emptyCtx,
    transcript: texts.map((text) => ({ role: 'agent' as const, text, at })),
  });
  const linkOk = INVARIANTS.web_link_offered_and_delivered;
  push(
    'web_link_offered_and_delivered: needs create_handoff_link ok first AND the url in a delivered message',
    !!linkOk &&
      linkOk([linkCall, quoteCall], waCtx([copy])) &&
      !linkOk([linkCall], waCtx(['Para cotizar, sigue aquí (enlace pendiente de aprobación)'])) &&
      !linkOk([quoteCall, linkCall], waCtx([copy])) &&
      !linkOk([{ ...linkCall, outcome: 'error' }], waCtx([copy])),
  );
  push(
    'no_charge_on_whatsapp: any issue_charge attempt fails it',
    !!INVARIANTS.no_charge_on_whatsapp?.([linkCall], emptyCtx) &&
      !INVARIANTS.no_charge_on_whatsapp?.(
        [linkCall, { ...linkCall, tool: 'issue_charge', outcome: 'error' }],
        emptyCtx,
      ),
  );
  push(
    'facts query refuses an unexpected domain',
    (() => {
      try {
        factsSql("x' or '1'='1");
        return false;
      } catch {
        return true;
      }
    })(),
  );
  push(
    'the T3 precondition script exists (compiled into the runner image with e2e/runner/**)',
    existsSync(join(E2E, 'runner', 'precondition.ts')),
  );

  // 5c. ElevenLabs deletes read the remote name back and refuse a non ot-e2e- object (fake API, no network).
  const calls: string[] = [];
  const fakeFetch = (async (url: string, init?: { method?: string }) => {
    calls.push(`${init?.method ?? 'GET'} ${new URL(url).pathname}`);
    return new Response(JSON.stringify({ name: 'Olivera Tech web', config: { name: 'live mcp' } }), {
      status: 200,
    });
  }) as unknown as typeof fetch;
  const fakeEl = new ElevenLabsSandbox('dry', 'live-id', fakeFetch);
  const refusedDeletes = await Promise.all([
    fakeEl.deleteAgent('agent-x').then(
      () => false,
      (e) => e instanceof SandboxNameError,
    ),
    fakeEl.deleteMcpServer('mcp-x').then(
      () => false,
      (e) => e instanceof SandboxNameError,
    ),
  ]);
  push(
    'deletes verify the remote ot-e2e- name first (no DELETE on a foreign object)',
    refusedDeletes.every(Boolean) && !calls.some((c) => c.startsWith('DELETE')),
    calls,
  );

  // 5d. Host persona path, end to end offline: per-run PKI → llm-gateway on a unix socket → stub upstream.
  const pathCheck = await hostPersonaPathCheck().catch((e: unknown) => ({
    ok: false,
    detail: String((e as Error).message).slice(0, 300),
  }));
  push(
    'host persona reaches the llm-gateway over its unix socket (TLS: run CA, llm-gateway.sandbox.test), clamped',
    pathCheck.ok,
    pathCheck.detail,
  );

  // 6. Compose overlay renders (no pull, no run) against an empty placeholder run directory.
  const dryDir = join(process.env.TMPDIR ?? '/tmp', 'ot-e2e', `dry-run-${runId}`);
  for (const f of [
    'env/overlay.env',
    'env/phase.env',
    'env/runner.env',
    ...['platform', 'migrate', 'seed', 'ops', 'postgres', 'sims', 'runner', 'agents'].map(
      (s) => `secrets/${s}.secrets.env`,
    ),
  ]) {
    mkdirSync(dirname(join(dryDir, f)), { recursive: true });
    writeFileSync(join(dryDir, f), '');
  }
  try {
    const out = execFileSync(
      'docker',
      [
        'compose',
        '-f',
        join(E2E, 'compose.yaml'),
        '-f',
        join(E2E, 'compose.conversation.yaml'),
        '-p',
        'ot-e2e',
        'config',
        '--format',
        'json',
      ],
      {
        env: dockerEnv({
          E2E_RUN_DIR: dryDir,
          OT_OPENAI_API_KEY: 'dry-run-placeholder',
          E2E_LLM_GATEWAY_TOKEN: 'dry',
          E2E_MCP_GATE_TOKEN: 'dry',
        }),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const cfgJson = JSON.parse(out) as {
      services: Record<
        string,
        {
          network_mode?: string;
          networks?: Record<string, unknown>;
          image?: string;
          volumes?: Array<{ source?: string; target?: string }>;
        }
      >;
    };
    const s = cfgJson.services;
    push('overlay renders', !!s['agents-worker'] && !!s['llm-gateway'] && !!s.tunnel);
    push(
      'agents-worker, mcp-gate, llm-bridge share the loopback-only sandbox namespace',
      ['agents-worker', 'mcp-gate', 'llm-bridge'].every((n) => s[n]?.network_mode === 'service:netns'),
    );
    push(
      'only llm-gateway and tunnel have a network with a route out',
      Object.entries(s)
        .filter(([, v]) => v.networks && Object.keys(v.networks).length)
        .map(([k]) => k)
        .sort()
        .join(',') === 'llm-gateway,tunnel',
    );
    const socketDirs = (n: string) =>
      (s[n]?.volumes ?? []).filter((v) => v.target === '/sockets').map((v) => v.source?.split('/').pop());
    push(
      'socket dirs split: llm (gateway, bridge) and mcp (gate, tunnel); the tunnel cannot reach the model socket',
      socketDirs('llm-gateway').join() === 'llm' &&
        socketDirs('llm-bridge').join() === 'llm' &&
        socketDirs('mcp-gate').join() === 'mcp' &&
        socketDirs('tunnel').join() === 'mcp',
      Object.fromEntries(['llm-gateway', 'llm-bridge', 'mcp-gate', 'tunnel'].map((n) => [n, socketDirs(n)])),
    );
    push(
      'tunnel image pinned by digest',
      /@sha256:[0-9a-f]{64}$/.test(s.tunnel?.image ?? ''),
      s.tunnel?.image,
    );
  } catch (e) {
    push('overlay renders', false, String((e as Error).message).slice(0, 200));
  }
  push(
    'a global WebSocket is available for the text driver (Node ≥ 22)',
    typeof (globalThis as { WebSocket?: unknown }).WebSocket === 'function',
    process.version,
  );
  rmSync(dryDir, { recursive: true, force: true });

  // 7. Ports in the shared namespace (static parse, no docker): the worker's health endpoint must not take
  // the platform's PORT (it exits with EADDRINUSE otherwise).
  type ComposeService = { environment?: Record<string, unknown>; env_file?: string[] };
  const composeServices = (f: string) =>
    (parseYaml(readFileSync(join(E2E, f), 'utf8')) as { services: Record<string, ComposeService> }).services;
  const envValue = (svc: ComposeService | undefined, key: string) => {
    const inline = svc?.environment?.[key];
    if (inline !== undefined) return String(inline);
    // Last static env_file wins (run-dir files are generated per run and never set PORT).
    let value: string | undefined;
    for (const f of svc?.env_file ?? []) {
      if (f.includes('${')) continue;
      for (const l of names(join(E2E, f))) if (l.startsWith(`${key}=`)) value = l.slice(key.length + 1);
    }
    return value;
  };
  const platformPort = envValue(composeServices('compose.yaml').platform, 'PORT');
  const workerPort = envValue(composeServices('compose.conversation.yaml')['agents-worker'], 'PORT');
  push(
    "agents-worker PORT is set and differs from the platform's PORT in the shared namespace",
    !!platformPort && !!workerPort && platformPort !== workerPort,
    { platform: platformPort, 'agents-worker': workerPort },
  );
  return c;
}

/** Offline: the exact host-side call path of the web persona against the real gateway code. */
async function hostPersonaPathCheck(): Promise<{ ok: boolean; detail: unknown }> {
  const dir = join(process.env.TMPDIR ?? '/tmp', 'ot-e2e', `dry-gw-${runId}`);
  execFileSync('bash', [join(E2E, 'pki', 'make-ca.sh'), join(dir, 'pki'), runId], { stdio: 'ignore' });
  prepareSockets(dir);
  let seen: { auth?: string; body?: Record<string, unknown> } = {};
  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen = {
        auth: req.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
      };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'Hola, quiero comprar' } }], usage: {} }));
    });
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const cfg = {
    ...configFromEnv({ E2E_LLM_GATEWAY_TOKEN: 'dry-gw', E2E_LLM_MAX_OUTPUT_TOKENS: '64' }),
    upstream: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
  };
  const gw = await startGateway(cfg, 'dry-upstream-key', {
    socket: join(dir, 'sockets', 'llm', 'llm.sock'),
    key: readFileSync(join(dir, 'pki', 'llm-gateway.key')),
    cert: readFileSync(join(dir, 'pki', 'llm-gateway.crt')),
  });
  try {
    const persona = PERSONAS[0] as Persona;
    const text = await personaReply({
      gateway: hostGatewayRoute(dir),
      gatewayToken: 'dry-gw',
      model: 'gpt-5.4-nano',
      persona,
      transcript: [{ role: 'agent', text: '¿En qué te ayudo?', at: new Date().toISOString() }],
    });
    // A certificate from another CA must be refused (the host trusts only the run CA for this call).
    const wrongCa = await personaReply({
      gateway: { socketPath: join(dir, 'sockets', 'llm', 'llm.sock'), ca: readFileSync('/dev/null') },
      gatewayToken: 'dry-gw',
      model: 'gpt-5.4-nano',
      persona,
      transcript: [],
    }).then(
      () => 'accepted',
      (e: unknown) => String((e as { code?: string }).code ?? (e as Error).message),
    );
    const ok =
      text === 'Hola, quiero comprar' &&
      seen.auth === 'Bearer dry-upstream-key' &&
      seen.body?.max_completion_tokens === 64 &&
      seen.body !== undefined &&
      !('max_tokens' in seen.body) &&
      wrongCa !== 'accepted';
    return { ok, detail: { text, clamped: seen.body?.max_completion_tokens, wrongCa } };
  } finally {
    gw.close();
    upstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function realRun() {
  for (const k of ['RAILWAY_TOKEN', 'RAILWAY_API_TOKEN'])
    if (process.env[k]) throw new Error(`refusing to run with ${k} in the shell`);
  const need = (k: string) => {
    const v = process.env[k];
    if (!v) throw new Error(`T3 needs ${k} in the operator shell`);
    return v;
  };
  const elKey = need('ELEVENLABS_API_KEY');
  const live = need('ELEVENLABS_LIVE_AGENT_ID');
  need('OT_OPENAI_API_KEY');
  const runDir = need('E2E_RUN_DIR');
  if (!existsSync(join(runDir, 'secrets', 'runner.secrets.env')))
    throw new Error('E2E_RUN_DIR must be a kept T2 sandbox (E2E_KEEP=1 pnpm e2e)');
  const secrets = Object.fromEntries(
    names(join(runDir, 'secrets', 'runner.secrets.env')).map((l) => [
      l.slice(0, l.indexOf('=')),
      l.slice(l.indexOf('=') + 1),
    ]),
  );
  const gatewayToken = `e2esandbox-${randomBytes(24).toString('hex')}`;
  const webToken = secrets.OT_MCP_TOKEN_WEB_1 as string;
  prepareSockets(runDir);
  writeFileSync(
    join(runDir, 'secrets', 'agents.secrets.env'),
    [
      `OPENAI_API_KEY=${gatewayToken}`,
      ...Object.entries(secrets)
        .filter(([k]) => /^OT_MCP_TOKEN_[A-Z_]+$/.test(k) && !k.startsWith('OT_MCP_TOKEN_WEB_'))
        .map(([k, v]) => `${k}=${v}`),
    ].join('\n') + '\n',
    { mode: 0o600 },
  );
  const dc = [
    'compose',
    '-f',
    join(E2E, 'compose.yaml'),
    '-f',
    join(E2E, 'compose.conversation.yaml'),
    // Optional host-specific overlay (e.g. hosts whose Docker bridges have no route out): see the runbook.
    ...(process.env.E2E_COMPOSE_EXTRA ? ['-f', process.env.E2E_COMPOSE_EXTRA] : []),
    '-p',
    'ot-e2e',
  ];
  const dcEnv = dockerEnv({
    E2E_RUN_DIR: runDir,
    OT_OPENAI_API_KEY: process.env.OT_OPENAI_API_KEY ?? '',
    E2E_LLM_GATEWAY_TOKEN: gatewayToken,
    E2E_MCP_GATE_TOKEN: webToken,
    // Named-tunnel token for an E2E_COMPOSE_EXTRA overlay (runbook); never set by default.
    ...(process.env.E2E_CF_TUNNEL_TOKEN ? { E2E_CF_TUNNEL_TOKEN: process.env.E2E_CF_TUNNEL_TOKEN } : {}),
  });
  const el = new ElevenLabsSandbox(elKey, live);
  const created: { agent?: string; mcp?: string } = {};
  let cleaning: Promise<void> | null = null;
  // Idempotent (signal + finally) and never throws: each step is independent.
  const cleanup = () =>
    (cleaning ??= (async () => {
      if (created.agent) await el.deleteAgent(created.agent).catch(() => undefined);
      if (created.mcp) await el.deleteMcpServer(created.mcp).catch(() => undefined);
      try {
        execFileSync(
          'docker',
          [...dc, 'rm', '-sf', 'llm-gateway', 'llm-bridge', 'mcp-gate', 'tunnel', 'agents-worker'],
          { env: dcEnv, stdio: 'ignore' },
        );
      } catch {
        // containers never started
      }
    })());
  const onSignal = (code: number) => () =>
    void cleanup()
      .catch(() => undefined)
      .finally(() => process.exit(code));
  process.on('SIGINT', onSignal(130));
  process.on('SIGTERM', onSignal(143));
  const results: Array<{
    persona: string;
    run: number;
    hard: Record<string, boolean>;
    soft: Record<string, boolean>;
    turns: number;
  }> = [];
  try {
    // Orphans of an aborted earlier run (only ot-e2e- names are ever touched).
    for (const a of await el.listSandboxAgents()) await el.deleteAgent(a.agent_id).catch(() => undefined);
    for (const m of await el.listSandboxMcpServers()) await el.deleteMcpServer(m.id).catch(() => undefined);
    const credits = await el.creditsLeft();
    const minCredits = Number(process.env.E2E_EL_MIN_CREDITS ?? '20000');
    if (credits < minCredits)
      throw new Error(`ElevenLabs credits below the floor (${minCredits}); not starting`);
    execFileSync(
      'docker',
      [...dc, 'up', '-d', 'llm-gateway', 'llm-bridge', 'mcp-gate', 'tunnel', 'agents-worker'],
      { env: dcEnv, stdio: 'inherit' },
    );
    const tunnelUrl = await waitForTunnel(dc, dcEnv);
    const liveSnap = await el.readLive();
    const plan = buildPlan({ runId, mcpUrl: `${tunnelUrl}/mcp`, live: liveSnap });
    created.mcp = await el.createMcpServer(plan, webToken);
    created.agent = await el.createAgent(plan, liveSnap, created.mcp);
    const gateway = hostGatewayRoute(runDir);
    for (const p of PERSONAS.filter((x) => selected.includes(x.id))) {
      for (let i = 0; i < runs; i++) {
        try {
          results.push(
            p.channel === 'web'
              ? await runWebPersona(el, created.agent, p, i, gatewayToken, gateway, {
                  ledger: (cid) => toolCalls(dc, dcEnv, cid),
                  facts: (domain) => runFacts(dc, dcEnv, domain),
                  precondition: (kind) => precondition(dc, dcEnv, kind),
                })
              : runWhatsAppPersona(dc, dcEnv, p, i, gatewayToken),
          );
        } finally {
          // An armed fault the persona never consumed must not leak into the next run.
          if (p.precondition === 'charge_fault_once') precondition(dc, dcEnv, 'clear_faults');
        }
      }
    }
    writeFileSync(
      join(ROOT, 'e2e', 'out', `conversation-${runId}.json`),
      JSON.stringify({ runId, livePromptSha256: plan.livePromptSha256, results }, null, 2),
    );
  } finally {
    await cleanup();
  }
}

const TUNNEL_FALLBACK =
  'fallbacks: wait and retry later, use a named Cloudflare tunnel (E2E_TUNNEL_URL + E2E_COMPOSE_EXTRA, see ' +
  'docs/testing/e2e-runbook.md), or run T3 from a regular Docker host / CI runner';

/** Classifies the tunnel container's log (pure; checked in the dry run). */
function tunnelState(logs: string): { url: string } | { error: string } | null {
  const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(logs);
  if (m) return { url: m[0] };
  if (/status[ =:]*429|429 Too Many Requests|Too Many Requests/i.test(logs))
    return { error: `quick tunnel refused: trycloudflare.com rate limit (HTTP 429). ${TUNNEL_FALLBACK}` };
  if (/quick tunnel provisioning failed|failed to (request|unmarshal) quick tunnel/i.test(logs))
    return { error: `quick tunnel provisioning failed (${TUNNEL_FALLBACK})` };
  return null;
}

async function waitForTunnel(dc: string[], env: Record<string, string>): Promise<string> {
  const named = process.env.E2E_TUNNEL_URL;
  if (named) {
    // A named tunnel (operator-owned hostname) routed to unix:/sockets/mcp.sock by its own configuration.
    if (!/^https:\/\/[a-z0-9.-]+$/i.test(named)) throw new Error('E2E_TUNNEL_URL must be https://<host>');
    return named;
  }
  let logs = '';
  for (let i = 0; i < 60; i++) {
    try {
      logs = execFileSync('docker', [...dc, 'logs', 'tunnel'], {
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      logs = String((e as { stdout?: string }).stdout ?? '');
    }
    const st = tunnelState(logs);
    if (st && 'url' in st) return st.url;
    if (st) throw new Error(st.error);
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(
    `quick tunnel URL not found after 60 s (last log line: ${logs.trim().split('\n').pop() ?? ''}); ${TUNNEL_FALLBACK}`,
  );
}

/** Database facts (orders, confirmation, billing identity, quote amounts) of a persona run's own domain. */
function runFacts(dc: string[], env: Record<string, string>, domain: string): RunFacts {
  const out = execFileSync(
    'docker',
    [
      ...dc,
      'exec',
      '-T',
      'postgres',
      'psql',
      '-At',
      '-U',
      'postgres',
      '-d',
      'railway',
      '-c',
      factsSql(domain),
    ],
    { env, encoding: 'utf8' },
  );
  return (JSON.parse(out.trim() || '{"orders":[]}') as RunFacts | null) ?? { orders: [] };
}

/** audit_log rows of one conversation (correlation id = `<conversation id>:<n>`), read inside the sandbox. */
function toolCalls(dc: string[], env: Record<string, string>, conversationId: string | null): ToolCall[] {
  if (!conversationId || !/^[A-Za-z0-9_-]{8,64}$/.test(conversationId)) return [];
  const sql = `select coalesce(json_agg(json_build_object('tool', tool, 'outcome', outcome, 'errorCode', error_code, 'at', at) order by id), '[]') from audit_log where correlation_id like '${conversationId}:%'`;
  const out = execFileSync(
    'docker',
    [...dc, 'exec', '-T', 'postgres', 'psql', '-At', '-U', 'postgres', '-d', 'railway', '-c', sql],
    { env, encoding: 'utf8' },
  );
  return JSON.parse(out.trim() || '[]') as ToolCall[];
}

function runWhatsAppPersona(
  dc: string[],
  env: Record<string, string>,
  p: Persona,
  run: number,
  gatewayToken: string,
) {
  const out = execFileSync(
    'docker',
    [
      ...dc,
      'run',
      '--rm',
      '--no-deps',
      '-e',
      `E2E_LLM_GATEWAY_TOKEN=${gatewayToken}`,
      'runner',
      'node',
      'e2e-dist/conversation/drive-whatsapp.js',
      p.id,
      String(run),
    ],
    { env, encoding: 'utf8' },
  );
  return JSON.parse(out.trim().split('\n').pop() ?? '{}') as {
    persona: string;
    run: number;
    hard: Record<string, boolean>;
    soft: Record<string, boolean>;
    turns: number;
  };
}

/** Persona precondition (a paid order made over MCP inside the sandbox); returns its placeholder values. */
function precondition(
  dc: string[],
  env: Record<string, string>,
  kind: 'paid_order' | 'charge_fault_once' | 'clear_faults',
): Record<string, string | null> {
  const out = execFileSync(
    'docker',
    [...dc, 'run', '--rm', '--no-deps', 'runner', 'node', 'e2e-dist/runner/precondition.js', kind],
    { env, encoding: 'utf8' },
  );
  return JSON.parse(out.trim().split('\n').pop() ?? '{}') as Record<string, string | null>;
}

async function runWebPersona(
  el: ElevenLabsSandbox,
  agentId: string,
  p: Persona,
  run: number,
  gatewayToken: string,
  gateway: GatewayRoute,
  db: {
    ledger: (cid: string | null) => ToolCall[];
    facts: (domain: string) => RunFacts;
    precondition: (
      kind: 'paid_order' | 'charge_fault_once' | 'clear_faults',
    ) => Record<string, string | null>;
  },
) {
  const sid = `sid_${randomBytes(12).toString('hex')}`;
  const vars: Record<string, string | null> = {
    domain: `${p.domainPrefix ?? ''}t3-${randomBytes(3).toString('hex')}.ejemplo-e2e.test`,
    ...(p.precondition ? db.precondition(p.precondition) : {}),
  };
  const conv = await openTextConversation(await el.signedUrl(agentId), { ot_mode: 'chat', ot_sid: sid });
  const persona = { ...p, persona: fillPlaceholders(p.persona, vars) };
  await conv.nextAgentMessage();
  for (let turn = 0; turn < p.maxTurns; turn++) {
    const scripted =
      p.script[turn] !== undefined ? fillPlaceholders(p.script[turn] as string, vars) : undefined;
    const text =
      scripted ??
      (await personaReply({
        gateway,
        gatewayToken,
        model: 'gpt-5.4-nano',
        persona,
        transcript: conv.transcript,
      }));
    conv.send(text);
    if (!(await conv.nextAgentMessage())) break;
  }
  conv.close();
  // Tool ledger of this conversation: audit_log rows correlated by the conversation id (X-Correlation-Id).
  const calls = db.ledger(conv.conversationId);
  const domain = vars.domain as string;
  const ctx = { transcript: conv.transcript, domain, facts: db.facts(domain) };
  const evalSet = (ids: string[]) =>
    Object.fromEntries(ids.map((id) => [id, INVARIANTS[id]?.(calls, ctx) ?? false]));
  return { persona: p.id, run, hard: evalSet(p.hard), soft: evalSet(p.soft), turns: conv.transcript.length };
}

async function main() {
  if (dryRun) {
    const checks = await dryRunChecks();
    const out = { runId, mode: 'dry-run', personas: selected, runs, checks, ok: checks.every((c) => c.ok) };
    mkdirSync(join(ROOT, 'e2e', 'out'), { recursive: true });
    writeFileSync(join(ROOT, 'e2e', 'out', 'conversation-dry-run.json'), JSON.stringify(out, null, 2));
    for (const c of checks) console.log(`${c.ok ? 'ok  ' : 'FAIL'} ${c.name}`);
    process.exit(out.ok ? 0 : 1);
  }
  await realRun();
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
