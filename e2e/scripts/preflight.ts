/**
 * Host-side preflight of the e2e sandbox (layer C). Subcommands:
 *   gen <runDir>            per-run dummy secrets, one env file per service (never committed)
 *   check <runDir>          env drift, production flag parity, secret hygiene, host environment
 *   compose-lint <file>     `docker compose config --format json` output: mounts, ports, privileges
 *   runtime-env <file>      `docker inspect` of the platform container: env keys == production ∪ sandbox-only
 * Values are never printed: only variable names.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const E2E = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG = join(E2E, 'config');
export const MARKER = 'e2esandbox';

/** Platform variables that are credentials: generated per run, never committed. */
export const PLATFORM_SECRET_NAMES = [
  'DATABASE_URL',
  'KAIA_PAY_API_KEY',
  'KAIA_PAY_WEBHOOK_SECRET',
  'OT_RC_API_KEY',
  'OT_RC_PROXY_URL',
  'OT_RC_LIMITS_ADMIN_TOKEN',
  'OT_FINANCE_RELEASE_TOKEN',
  'OT_GROKBOT_FINANCE_WEBHOOK_SECRET',
  'POSTHOG_API_KEY',
  'ANALYTICS_PSEUDONYM_KEY',
  'AUTH_CODE_PEPPER',
  'RESEND_API_KEY',
  'RESEND_WEBHOOK_SECRET',
  'WHATSAPP_ACCESS_TOKEN',
  'WHATSAPP_APP_SECRET',
  'WHATSAPP_VERIFY_TOKEN',
  'ELEVENLABS_WEBHOOK_SECRET',
] as const;

/** MCP agents registered by `seed` (the orchestrator role names + several web lanes for rate limits). */
export const WEB_LANES = 8;
export const AGENT_TOKENS: Array<{ env: string; name: string; role: string }> = [
  ...Array.from({ length: WEB_LANES }, (_, i) => ({
    env: `OT_MCP_TOKEN_WEB_${i + 1}`,
    name: `e2e-web-${i + 1}`,
    role: 'web_attention',
  })),
  { env: 'OT_MCP_TOKEN_ATTENTION', name: 'e2e-attention', role: 'attention' },
  { env: 'OT_MCP_TOKEN_SALES', name: 'e2e-sales', role: 'sales' },
  { env: 'OT_MCP_TOKEN_SUPPORT', name: 'e2e-support', role: 'support' },
  { env: 'OT_MCP_TOKEN_MARKETING', name: 'e2e-marketing', role: 'marketing' },
  { env: 'OT_MCP_TOKEN_FINANCE_SUPERVISOR', name: 'e2e-finance', role: 'finance_supervisor' },
  { env: 'OT_MCP_TOKEN_CEO', name: 'e2e-ceo', role: 'ceo' },
  { env: 'OT_MCP_TOKEN_QA', name: 'e2e-qa', role: 'qa' },
];

/** Names that must never be defined in the host shell of a T2 run (real credentials live there). */
const HOST_REFUSED = [
  'ELEVENLABS_API_KEY',
  'OT_OPENAI_API_KEY',
  'OPENAI_API_KEY',
  'RAILWAY_TOKEN',
  'RAILWAY_API_TOKEN',
  'BOARD_TOKEN',
  ...PLATFORM_SECRET_NAMES,
];

const CREDENTIAL_NAME = /(_KEY|_SECRET|_TOKEN|_PEPPER|PASSWORD|^DATABASE_URL|_PROXY_URL|_PASS)$/;

const hex = (n: number) => randomBytes(n).toString('hex');
const tok = (n = 24) => `${MARKER}-${hex(n)}`;

export function parseEnvFile(text: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i <= 0) throw new Error(`malformed env line (name: ${t.slice(0, 40)})`);
    m.set(t.slice(0, i), t.slice(i + 1));
  }
  return m;
}
const readEnv = (p: string) =>
  existsSync(p) ? parseEnvFile(readFileSync(p, 'utf8')) : new Map<string, string>();
const writeEnv = (p: string, vars: Record<string, string>) => {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(
    p,
    `${Object.entries(vars)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n')}\n`,
    { mode: 0o600 },
  );
};
export const namesFile = (p: string) =>
  readFileSync(p, 'utf8')
    .split('\n')
    .map((l) => l.split('|')[0]?.trim() ?? '')
    .filter((l) => l && !l.startsWith('#'));

/** Business figures that the uncommitted operator overlay may replace (never secrets, never hosts). */
const OVERLAY_ALLOWED = new Set([
  'CAP_MAX_AMOUNT_MINOR',
  'CAP_MAX_QUANTITY',
  'QUOTE_VALIDITY_HOURS',
  'RATE_LIMIT_PER_MINUTE',
  'VOICE_MONTHLY_CAP_MINUTES',
  'OT_RC_BALANCE_MARGIN_PCT',
  'OT_RC_MAX_ORDER_USD',
  'OT_RC_MAX_DAY_USD',
  'OT_RC_LIMITS_CEILING_ORDER_USD',
  'OT_RC_LIMITS_CEILING_DAY_USD',
  'OT_RC_LOW_BALANCE',
  'OT_RC_FX_USD_BOB_FALLBACK',
  'KB_REQUIRED_POLICY_KEYS',
  'LOG_LEVEL',
]);

function gen(runDir: string) {
  const s = join(runDir, 'secrets');
  const dbPass = { app: hex(16), migrator: hex(16), reader: hex(16), admin: hex(16) };
  const proxyPass = `${MARKER}${hex(12)}`;
  const resendWebhookKey = Buffer.from(`${MARKER}:${hex(24)}`).toString('base64');
  const platform: Record<string, string> = {
    DATABASE_URL: `postgres://oat_app:${MARKER}${dbPass.app}@postgres.railway.internal:5432/railway`,
    KAIA_PAY_API_KEY: `pbk_test_${MARKER}${hex(12)}`,
    KAIA_PAY_WEBHOOK_SECRET: `whsec_${MARKER}${hex(16)}`,
    OT_RC_API_KEY: tok(16),
    OT_RC_PROXY_URL: `http://e2e:${proxyPass}@rc-proxy.sandbox.test:3128`,
    OT_RC_LIMITS_ADMIN_TOKEN: tok(),
    OT_FINANCE_RELEASE_TOKEN: tok(),
    OT_GROKBOT_FINANCE_WEBHOOK_SECRET: tok(),
    POSTHOG_API_KEY: `phc_${MARKER}${hex(16)}`,
    ANALYTICS_PSEUDONYM_KEY: tok(),
    AUTH_CODE_PEPPER: tok(),
    RESEND_API_KEY: `re_${MARKER}${hex(12)}`,
    RESEND_WEBHOOK_SECRET: `whsec_${resendWebhookKey}`,
    WHATSAPP_ACCESS_TOKEN: `${MARKER}${hex(20)}`,
    WHATSAPP_APP_SECRET: tok(16),
    WHATSAPP_VERIFY_TOKEN: tok(16),
    ELEVENLABS_WEBHOOK_SECRET: tok(),
  };
  const agents = Object.fromEntries(AGENT_TOKENS.map((a) => [a.env, tok(24)]));
  const board = tok(24);
  const boardSha = createHash('sha256').update(board).digest('hex');
  const control = tok(24);
  const opsToken = tok(24);
  writeEnv(join(s, 'platform.secrets.env'), platform);
  writeEnv(join(s, 'migrate.secrets.env'), {
    DATABASE_URL: `postgres://oat_migrator:${MARKER}${dbPass.migrator}@postgres.railway.internal:5432/railway`,
  });
  writeEnv(join(s, 'seed.secrets.env'), { BOARD_TOKEN: board, BOARD_TOKEN_SHA256: boardSha, ...agents });
  writeEnv(join(s, 'ops.secrets.env'), {
    BOARD_TOKEN: board,
    BOARD_TOKEN_SHA256: boardSha,
    E2E_OPS_TOKEN: opsToken,
  });
  writeEnv(join(s, 'postgres.secrets.env'), { POSTGRES_PASSWORD: `${MARKER}${dbPass.admin}` });
  writeEnv(join(s, 'db.secrets.env'), {
    E2E_DB_ADMIN_PASS: `${MARKER}${dbPass.admin}`,
    E2E_DB_APP_PASS: `${MARKER}${dbPass.app}`,
    E2E_DB_MIGRATOR_PASS: `${MARKER}${dbPass.migrator}`,
    E2E_DB_READER_PASS: `${MARKER}${dbPass.reader}`,
  });
  writeEnv(join(s, 'sims.secrets.env'), {
    E2E_CONTROL_TOKEN: control,
    KAIA_PAY_API_KEY: platform.KAIA_PAY_API_KEY as string,
    KAIA_PAY_WEBHOOK_SECRET: platform.KAIA_PAY_WEBHOOK_SECRET as string,
    OT_RC_API_KEY: platform.OT_RC_API_KEY as string,
    E2E_PROXY_USER: 'e2e',
    E2E_PROXY_PASS: proxyPass,
    RESEND_API_KEY: platform.RESEND_API_KEY as string,
    WHATSAPP_ACCESS_TOKEN: platform.WHATSAPP_ACCESS_TOKEN as string,
    POSTHOG_API_KEY: platform.POSTHOG_API_KEY as string,
    OT_GROKBOT_FINANCE_WEBHOOK_SECRET: platform.OT_GROKBOT_FINANCE_WEBHOOK_SECRET as string,
  });
  writeEnv(join(s, 'runner.secrets.env'), {
    ...agents,
    E2E_CONTROL_TOKEN: control,
    E2E_OPS_TOKEN: opsToken,
    WHATSAPP_APP_SECRET: platform.WHATSAPP_APP_SECRET as string,
    WHATSAPP_VERIFY_TOKEN: platform.WHATSAPP_VERIFY_TOKEN as string,
    ELEVENLABS_WEBHOOK_SECRET: platform.ELEVENLABS_WEBHOOK_SECRET as string,
    RESEND_WEBHOOK_SECRET: platform.RESEND_WEBHOOK_SECRET as string,
    OT_FINANCE_RELEASE_TOKEN: platform.OT_FINANCE_RELEASE_TOKEN as string,
    OT_RC_LIMITS_ADMIN_TOKEN: platform.OT_RC_LIMITS_ADMIN_TOKEN as string,
    KAIA_PAY_WEBHOOK_SECRET: platform.KAIA_PAY_WEBHOOK_SECRET as string,
    E2E_DB_READ_URL: `postgres://e2e_reader:${MARKER}${dbPass.reader}@postgres.railway.internal:5432/railway`,
    E2E_DB_ADMIN_URL: `postgres://postgres:${MARKER}${dbPass.admin}@postgres.railway.internal:5432/railway`,
  });
  // Every dummy value of the run, for the log-hygiene scan (S-LOG-01). Host-only file.
  const all = [platform, agents, { board, control, opsToken, proxyPass }, dbPass].flatMap((o) =>
    Object.values(o),
  );
  writeFileSync(join(s, 'all-dummy-values.txt'), `${all.join('\n')}\n`, { mode: 0o600 });

  // Operator overlay (uncommitted): only allow-listed business figures pass through.
  const overlay = readEnv(join(E2E, '.local', 'overlay.env'));
  const kept: Record<string, string> = {};
  const dropped: string[] = [];
  for (const [k, v] of overlay) {
    if (OVERLAY_ALLOWED.has(k)) kept[k] = v;
    else dropped.push(k);
  }
  writeEnv(join(runDir, 'env', 'overlay.env'), kept);
  console.log(JSON.stringify({ generated: true, overlayKeys: Object.keys(kept), overlayDropped: dropped }));
}

function check(runDir: string) {
  const problems: string[] = [];
  const prod = new Set(namesFile(join(CONFIG, 'production-env-names.txt')));
  const sandboxOnly = new Set(namesFile(join(CONFIG, 'sandbox-only-env-names.txt')));
  const committed = readEnv(join(CONFIG, 'platform.sandbox.env'));
  const only = readEnv(join(CONFIG, 'platform.sandbox-only.env'));
  const secrets = readEnv(join(runDir, 'secrets', 'platform.secrets.env'));
  const overlay = readEnv(join(runDir, 'env', 'overlay.env'));

  // 1. Name drift: committed ∪ secrets == production names, exactly.
  const keys = new Set([...committed.keys(), ...secrets.keys()]);
  const missing = [...prod].filter((k) => !keys.has(k));
  const extra = [...keys].filter((k) => !prod.has(k));
  for (const k of missing) problems.push(`env drift: production variable ${k} missing from the sandbox`);
  for (const k of extra)
    problems.push(`env drift: ${k} is not a production variable (move it to the sandbox-only file)`);
  for (const k of only.keys())
    if (!sandboxOnly.has(k))
      problems.push(`env drift: sandbox-only ${k} is not listed in sandbox-only-env-names.txt`);
  for (const k of only.keys())
    if (prod.has(k)) problems.push(`env drift: ${k} is a production name in the sandbox-only file`);
  for (const k of overlay.keys())
    if (!committed.has(k)) problems.push(`overlay: ${k} is not a committed key`);

  // 2. Known production flags must have the production value.
  const flags = readEnv(join(CONFIG, 'production-flags.txt'));
  const effective = new Map([...committed, ...overlay]);
  for (const [k, v] of flags)
    if (effective.get(k) !== v) problems.push(`flag parity: ${k} differs from production`);

  // 3. Secret hygiene: committed files carry no credential; every generated credential carries the marker.
  for (const [k] of [...committed, ...only])
    if (CREDENTIAL_NAME.test(k)) problems.push(`secret hygiene: credential ${k} in a committed env file`);
  for (const k of PLATFORM_SECRET_NAMES)
    if (!secrets.has(k)) problems.push(`secret hygiene: ${k} not generated`);
  for (const file of ['platform', 'seed', 'ops', 'sims', 'runner', 'migrate', 'postgres', 'db']) {
    for (const [k, v] of readEnv(join(runDir, 'secrets', `${file}.secrets.env`))) {
      // Every generated value is a credential except the board token hash and the proxy user name.
      if (k === 'BOARD_TOKEN_SHA256' || k === 'E2E_PROXY_USER') continue;
      const decoded =
        k === 'RESEND_WEBHOOK_SECRET' ? Buffer.from(v.replace(/^whsec_/, ''), 'base64').toString('utf8') : v;
      if (!decoded.includes(MARKER)) problems.push(`secret hygiene: ${file}:${k} lacks the ${MARKER} marker`);
    }
  }
  // Real-key shapes anywhere in the env files that reach a container, unless they carry the marker.
  const SHAPES = [
    /pbk_(live|test)_/,
    /\bre_[A-Za-z0-9_]{8,}/,
    /whsec_/,
    /phc_/,
    /EAA[A-Za-z0-9]{20,}/,
    /sk-[A-Za-z0-9_-]{20,}/,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  ];
  for (const [k, v] of [...committed, ...only, ...overlay])
    if (SHAPES.some((r) => r.test(v)) && !v.includes(MARKER))
      problems.push(`secret hygiene: ${k} looks like a real key`);

  // 4. Nothing sensitive in the host environment of a T2 run: run.sh passes the NAMES of the operator shell's
  // variables (values never leave that shell); the scrubbed environment itself is checked too.
  const hostNames = new Set((process.env.E2E_HOST_ENV_NAMES ?? '').split(',').filter(Boolean));
  for (const k of HOST_REFUSED)
    if (hostNames.has(k) || process.env[k])
      problems.push(`host environment defines ${k}: unset it (T2 runs with no real credential around)`);

  if (problems.length) {
    for (const p of problems) console.error(`preflight: ${p}`);
    process.exit(1);
  }
  console.log(JSON.stringify({ envDrift: { missing, extra }, flagsChecked: flags.size, ok: true }));
}

function composeLint(file: string, runDir: string, repoRoot: string) {
  const cfg = JSON.parse(readFileSync(file, 'utf8')) as {
    services: Record<
      string,
      {
        volumes?: Array<{ type: string; source?: string }>;
        ports?: unknown[];
        privileged?: boolean;
        cap_add?: string[];
        network_mode?: string;
        networks?: Record<string, unknown>;
        environment?: Record<string, string>;
      }
    >;
  };
  const problems: string[] = [];
  const allowedRoots = [join(repoRoot, 'e2e'), join(repoRoot, 'kb', 'examples'), resolve(runDir)];
  // The operator overlay directory is read on the host by `gen` only; never mounted into a container.
  const localDir = join(repoRoot, 'e2e', '.local');
  for (const [name, svc] of Object.entries(cfg.services)) {
    if (svc.ports?.length) problems.push(`${name}: publishes ports`);
    if (svc.privileged) problems.push(`${name}: privileged`);
    if (svc.cap_add?.length) problems.push(`${name}: cap_add`);
    // Every service lives in the loopback-only namespace: the anchor itself, or joined to it, with no network.
    const netOk = name === 'netns' ? svc.network_mode === 'none' : svc.network_mode === 'service:netns';
    if (!netOk || Object.keys(svc.networks ?? {}).length)
      problems.push(
        `${name}: not in the loopback-only namespace (network_mode ${svc.network_mode ?? 'default'})`,
      );
    for (const v of svc.volumes ?? []) {
      if (v.type !== 'bind') continue;
      const src = resolve(v.source ?? '');
      // Never a directory named `secrets` (anywhere on the host), the Docker socket or the operator overlay.
      const segments = src.split('/');
      if (
        segments.includes('secrets') ||
        segments.at(-1) === 'docker.sock' ||
        src === localDir ||
        src.startsWith(`${localDir}/`)
      )
        problems.push(`${name}: forbidden mount`);
      else if (!allowedRoots.some((r) => src === r || src.startsWith(`${r}/`)))
        problems.push(`${name}: bind mount outside e2e/, kb/examples or the run dir`);
    }
  }
  if (problems.length) {
    for (const p of problems) console.error(`compose-lint: ${p}`);
    process.exit(1);
  }
  console.log(JSON.stringify({ composeLint: 'ok', services: Object.keys(cfg.services).length }));
}

/** The platform container's actual environment keys (minus the image's own) == production ∪ sandbox-only. */
function runtimeEnv(file: string, imageFile: string) {
  const inspect = JSON.parse(readFileSync(file, 'utf8')) as Array<{ Config: { Env: string[] } }>;
  const image = JSON.parse(readFileSync(imageFile, 'utf8')) as Array<{ Config: { Env: string[] } }>;
  const imageKeys = new Set((image[0]?.Config.Env ?? []).map((e) => e.split('=')[0]));
  const keys = new Set((inspect[0]?.Config.Env ?? []).map((e) => e.split('=')[0] as string));
  const prod = new Set(namesFile(join(CONFIG, 'production-env-names.txt')));
  const only = new Set(namesFile(join(CONFIG, 'sandbox-only-env-names.txt')));
  const missing = [...prod].filter((k) => !keys.has(k));
  // NODE_ENV comes from both the image and the service variables.
  const extra = [...keys].filter((k) => !prod.has(k) && !only.has(k) && !imageKeys.has(k));
  console.log(JSON.stringify({ missing, extra, ok: missing.length === 0 && extra.length === 0 }));
  if (missing.length || extra.length) process.exit(1);
}

const [cmd, a1, a2, a3] = process.argv.slice(2);
const isCli = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (!isCli) {
  // imported (T1 tests): no CLI
} else if (cmd === 'gen' && a1) gen(a1);
else if (cmd === 'check' && a1) check(a1);
else if (cmd === 'compose-lint' && a1 && a2 && a3) composeLint(a1, a2, a3);
else if (cmd === 'runtime-env' && a1 && a2) runtimeEnv(a1, a2);
else {
  console.error(
    'usage: preflight.ts gen|check <runDir> | compose-lint <json> <runDir> <repoRoot> | runtime-env <inspect.json> <image.json>',
  );
  process.exit(2);
}
