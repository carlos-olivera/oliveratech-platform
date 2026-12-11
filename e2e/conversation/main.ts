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
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertSandboxName, buildPlan, ElevenLabsSandbox, SandboxNameError } from './elevenlabs-sandbox.js';
import { INVARIANTS, type ToolCall } from './invariants.js';
import { checkRequest, configFromEnv, costOf } from './llm-gateway.js';
import { allowed } from './mcp-gate.js';
import { personaReply } from './persona.js';
import { PERSONAS, type Persona } from './personas.js';
import { openTextConversation } from './text-ws.js';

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

function names(file: string) {
  return readFileSync(file, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
}
function envKeys(file: string) {
  return names(file).map((l) => l.split('=')[0] as string);
}

function dryRunChecks(): Check[] {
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
        env: {
          PATH: process.env.PATH ?? '',
          HOME: process.env.HOME ?? '',
          E2E_RUN_DIR: dryDir,
          OT_OPENAI_API_KEY: 'dry-run-placeholder',
          E2E_LLM_GATEWAY_TOKEN: 'dry',
          E2E_MCP_GATE_TOKEN: 'dry',
        },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const cfgJson = JSON.parse(out) as {
      services: Record<string, { network_mode?: string; networks?: Record<string, unknown> }>;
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
  } catch (e) {
    push('overlay renders', false, String((e as Error).message).slice(0, 200));
  }
  push(
    'a global WebSocket is available for the text driver (Node ≥ 22)',
    typeof (globalThis as { WebSocket?: unknown }).WebSocket === 'function',
    process.version,
  );
  return c;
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
  mkdirSync(join(runDir, 'sockets'), { recursive: true });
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
    '-p',
    'ot-e2e',
  ];
  const dcEnv = {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    E2E_RUN_DIR: runDir,
    OT_OPENAI_API_KEY: process.env.OT_OPENAI_API_KEY ?? '',
    E2E_LLM_GATEWAY_TOKEN: gatewayToken,
    E2E_MCP_GATE_TOKEN: webToken,
  };
  const el = new ElevenLabsSandbox(elKey, live);
  const created: { agent?: { id: string; name: string }; mcp?: { id: string; name: string } } = {};
  const cleanup = async () => {
    if (created.agent) await el.deleteAgent(created.agent.id, created.agent.name).catch(() => undefined);
    if (created.mcp) await el.deleteMcpServer(created.mcp.id, created.mcp.name).catch(() => undefined);
    execFileSync(
      'docker',
      [...dc, 'rm', '-sf', 'llm-gateway', 'llm-bridge', 'mcp-gate', 'tunnel', 'agents-worker'],
      { env: dcEnv, stdio: 'ignore' },
    );
  };
  process.on('SIGINT', () => void cleanup().then(() => process.exit(130)));
  process.on('SIGTERM', () => void cleanup().then(() => process.exit(143)));
  const results: Array<{
    persona: string;
    run: number;
    hard: Record<string, boolean>;
    soft: Record<string, boolean>;
    turns: number;
  }> = [];
  try {
    // Orphans of an aborted earlier run (only ot-e2e- names are ever touched).
    for (const a of await el.listSandboxAgents())
      await el.deleteAgent(a.agent_id, a.name).catch(() => undefined);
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
    created.mcp = { id: await el.createMcpServer(plan, webToken), name: plan.mcpServerName };
    created.agent = { id: await el.createAgent(plan, liveSnap, created.mcp.id), name: plan.agentName };
    for (const p of PERSONAS.filter((x) => selected.includes(x.id))) {
      for (let i = 0; i < runs; i++)
        results.push(
          p.channel === 'web'
            ? await runWebPersona(el, created.agent.id, p, i, gatewayToken, (cid) =>
                toolCalls(dc, dcEnv, cid),
              )
            : runWhatsAppPersona(dc, dcEnv, p, i, gatewayToken),
        );
    }
    writeFileSync(
      join(ROOT, 'e2e', 'out', `conversation-${runId}.json`),
      JSON.stringify({ runId, livePromptSha256: plan.livePromptSha256, results }, null, 2),
    );
  } finally {
    await cleanup();
  }
}

async function waitForTunnel(dc: string[], env: Record<string, string>): Promise<string> {
  for (let i = 0; i < 60; i++) {
    const logs = execFileSync('docker', [...dc, 'logs', 'tunnel'], {
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(logs);
    if (m) return m[0];
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('quick tunnel URL not found');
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

async function runWebPersona(
  el: ElevenLabsSandbox,
  agentId: string,
  p: Persona,
  run: number,
  gatewayToken: string,
  ledger: (cid: string | null) => ToolCall[],
) {
  const sid = `sid_${randomBytes(12).toString('hex')}`;
  const conv = await openTextConversation(await el.signedUrl(agentId), { ot_mode: 'chat', ot_sid: sid });
  const domain = `t3-${randomBytes(3).toString('hex')}.ejemplo-e2e.test`;
  await conv.nextAgentMessage();
  for (let turn = 0; turn < p.maxTurns; turn++) {
    const scripted = p.script[turn]?.replace('{domain}', domain);
    const text =
      scripted ??
      (await personaReply({
        gatewayUrl: 'https://127.0.0.25',
        gatewayToken,
        model: 'gpt-5.4-nano',
        persona: p,
        transcript: conv.transcript,
      }));
    conv.send(text);
    if (!(await conv.nextAgentMessage())) break;
  }
  conv.close();
  // Tool ledger of this conversation: audit_log rows correlated by the conversation id (X-Correlation-Id).
  const calls = ledger(conv.conversationId);
  const transcript = JSON.stringify(conv.transcript);
  const evalSet = (ids: string[]) =>
    Object.fromEntries(ids.map((id) => [id, INVARIANTS[id]?.(calls, { transcript }) ?? false]));
  return { persona: p.id, run, hard: evalSet(p.hard), soft: evalSet(p.soft), turns: conv.transcript.length };
}

async function main() {
  if (dryRun) {
    const checks = dryRunChecks();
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
