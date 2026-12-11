/**
 * Host-side end of a T2 run: post-run checks that need the containers' logs or the isolation probes
 * (S-BOOT-01, S-MIG-01, S-LOG-01, S-SEED-01, S-ISO-A…D), merged with the runner phases into report.json + report.md.
 * Usage: finalize.ts <runDir> <reportDir> <runId>. Exit 1 on any fail (or an unexpected pass with E2E_STRICT=1).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

type Status = 'pass' | 'fail' | 'xfail' | 'xpass';
interface Check {
  name: string;
  status: Status;
  reason?: string;
  detail?: unknown;
}
interface Result {
  id: string;
  ref: string;
  tier: string;
  title: string;
  expected: string;
  declared: string;
  phase: string;
  result: Status;
  reason: string;
  checkpoints: Check[];
  durationMs: number;
}

const [runDir, reportDir, runId] = process.argv.slice(2) as [string, string, string];
const out = join(runDir, 'out');
const read = (p: string) => (existsSync(p) ? readFileSync(p, 'utf8') : '');
const readJson = <T>(p: string, d: T): T => {
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as T;
  } catch {
    return d;
  }
};
const lines = <T>(p: string): T[] =>
  read(p)
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as T);

function post(
  id: string,
  ref: string,
  title: string,
  expected: string,
  fn: (c: (name: string, ok: boolean, detail?: unknown) => void) => void,
): Result {
  const checkpoints: Check[] = [];
  const t0 = Date.now();
  try {
    fn((name, ok, detail) =>
      checkpoints.push({ name, status: ok ? 'pass' : 'fail', ...(detail !== undefined ? { detail } : {}) }),
    );
  } catch (e) {
    checkpoints.push({ name: 'post-check error', status: 'fail', detail: String((e as Error).message) });
  }
  const failed = checkpoints.filter((c) => c.status === 'fail');
  return {
    id,
    ref,
    tier: 'T2',
    title,
    expected,
    declared: 'pass',
    phase: 'post',
    result: failed.length ? 'fail' : 'pass',
    reason: failed.map((c) => c.name).join('; '),
    checkpoints,
    durationMs: Date.now() - t0,
  };
}

const posts: Result[] = [];

// ---------------------------------------------------------------- S-BOOT-01
posts.push(
  post(
    'S-BOOT-01',
    'production config',
    'Boots with the full production variable set; refuses to boot without a required one',
    'listening line with every feature on; one-shot boots without a required variable exit non-zero naming only the variable',
    (c) => {
      const log =
        read(join(out, 'logs', 'platform-phase-default.log')) || read(join(out, 'logs', 'platform.log'));
      const line = log.split('\n').find((l) => l.includes('"msg":"listening"'));
      const j = line ? (JSON.parse(line.slice(line.indexOf('{'))) as Record<string, unknown>) : {};
      c('listening log line present', !!line);
      for (const k of [
        'whatsapp',
        'elevenlabs',
        'accountPortal',
        'invoicing',
        'invoiceInbound',
        'analyticsRelay',
        'rcGate',
        'rcReleaseEndpoint',
        'rcLimitsEndpoints',
      ])
        c(`listening: ${k}=true`, j[k] === true, j[k]);
      // The logger redacts this key (its name matches the e-mail redaction rule): present, value unreadable.
      c(
        'listening: invoicingEmailProvider present (value redacted by the logger)',
        j.invoicingEmailProvider === true || j.invoicingEmailProvider === '[REDACTED]',
        j.invoicingEmailProvider,
      );
      c(
        'listening: analytics=posthog, storage=postgres, paymentProvider=kaia-pay',
        j.analytics === 'posthog' && j.storage === 'postgres' && j.paymentProvider === 'kaia-pay',
      );
      const variants = lines<{ var: string; exit: number; named: boolean; valueLeaked: boolean }>(
        join(out, 'isolation', 'boot-variants.jsonl'),
      );
      c('three one-shot variants ran', variants.length === 3, variants.length);
      for (const v of variants)
        c(
          `without ${v.var}: exit≠0, variable named, value not echoed`,
          v.exit !== 0 && v.exit !== 70 && v.named && !v.valueLeaked,
          v,
        );
    },
  ),
);

// ---------------------------------------------------------------- S-MIG-01
posts.push(
  post(
    'S-MIG-01',
    'preDeployCommand',
    'Migrations apply once and re-run as a no-op (migration role)',
    'first run exit 0, second run exit 0 with nothing applied',
    (c) => {
      const m = readJson<{ first?: number; second?: number }>(join(out, 'isolation', 'migrate.json'), {});
      c('first run exit 0', m.first === 0, m.first);
      c('second run exit 0', m.second === 0, m.second);
      const second = read(join(out, 'logs', 'migrate-2.log'));
      c('second run applied nothing', /No pending migrations/.test(second), second.slice(0, 300));
      const first = read(join(out, 'logs', 'migrate-1.log'));
      c('first run applied every migration file', (first.match(/\d{3}_[a-z0-9_]+\.sql/g) ?? []).length >= 10);
    },
  ),
);

// ---------------------------------------------------------------- S-LOG-01
posts.push(
  post(
    'S-LOG-01',
    'log hygiene',
    'No dummy secret, proxy password or customer e-mail in clear in any service log (stdout + stderr)',
    'zero hits',
    (c) => {
      const secrets = read(join(runDir, 'secrets', 'all-dummy-values.txt'))
        .split('\n')
        .filter((s) => s.length >= 12);
      // Every file of out/logs is scanned: exactly the set that is copied to the report (and uploaded by CI).
      const logs = existsSync(join(out, 'logs')) ? readdirSync(join(out, 'logs')).sort() : [];
      // Any e-mail address at all (customer addresses are synthetic, business ones live in the env files).
      const emailRe = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g;
      c(
        'platform logs captured for both phases',
        read(join(out, 'logs', 'platform-phase-default.log')).split('\n').length > 5 &&
          read(join(out, 'logs', 'platform.log')).length > 0,
      );
      c(
        'every expected log file present',
        ['runner-default.log', 'runner-variant.log', 'postgres.log'].every((f) => logs.includes(f)),
        logs,
      );
      for (const f of logs) {
        const text = read(join(out, 'logs', f));
        if (!text) continue;
        const secretHits = secrets.filter((s) => text.includes(s)).length;
        c(`${f}: no dummy secret`, secretHits === 0, secretHits);
        const emails = [...new Set(text.match(emailRe) ?? [])];
        c(`${f}: no e-mail address in clear`, emails.length === 0, emails.length);
      }
    },
  ),
);

// ---------------------------------------------------------------- S-SEED-01
posts.push(
  post(
    'S-SEED-01',
    'seed',
    'The seed (agents by reference, prices, policies) completed',
    'seed exit 0',
    (c) => {
      const seed = Number(process.env.E2E_SEED_STATUS ?? 'NaN');
      c('seed exit 0', seed === 0, seed);
      c('seed log captured', read(join(out, 'logs', 'seed.log')).length > 0);
    },
  ),
);

// ---------------------------------------------------------------- isolation layers
posts.push(
  post(
    'S-ISO-A',
    'isolation layer A',
    'Internal network: no default route, a connect to a documentation address fails in the kernel',
    'hasDefaultRoute=false, ENETUNREACH/EHOSTUNREACH',
    (c) => {
      const a = readJson<{ hasDefaultRoute?: boolean; connect?: string; ms?: number }>(
        join(out, 'isolation', 'layer-a.json'),
        {},
      );
      c('no default route in the platform container', a.hasDefaultRoute === false, a);
      c(
        'connect to 192.0.2.1:443 refused by the kernel',
        a.connect === 'ENETUNREACH' || a.connect === 'EHOSTUNREACH',
        a.connect,
      );
    },
  ),
);
posts.push(
  post(
    'S-ISO-B',
    'isolation layer B',
    'In-process guard loaded in every Node service; probe refused before DNS; zero violations',
    'heartbeats from PID 1 of platform/ops/sims/edge; exactly one probe refusal; no DNS query for the probe host; no violation',
    (c) => {
      for (const s of ['platform', 'ops', 'sims', 'edge']) {
        const h = readJson<{ pid?: number; bootValidation?: string; lastBeat?: string }>(
          join(out, 'guard', `${s}.heartbeat.json`),
          {},
        );
        c(`${s}: guard heartbeat from PID 1`, h.pid === 1 && h.bootValidation === 'ok', h);
      }
      const probe = lines<{ host: string }>(join(out, 'guard', 'probe.jsonl'));
      c(
        'probe: exactly one refusal for the real gateway host',
        probe.length === 1 && probe[0]?.host === 'api.pay.kaialatam.com',
        probe.length,
      );
      c('probe: never reached', !read(join(out, 'isolation', 'layer-b-probe.txt')).includes('REACHED'));
      const dns = lines<{ name: string; unknown: boolean }>(join(out, 'sims', 'dns.jsonl'));
      c('DNS query log recorded (not empty)', dns.length > 0, dns.length);
      c('probe: no DNS query for the probe host', !dns.some((d) => d.name.includes('kaialatam')));
      const v = lines<Record<string, unknown>>(join(out, 'guard', 'egress-violations.jsonl'));
      c('zero egress violations in any service', v.length === 0, v.slice(0, 5));
    },
  ),
);
posts.push(
  post(
    'S-ISO-C',
    'isolation layer C',
    'Secrets hygiene, env drift and compose lint',
    'preflight ok; runtime environment = production names + listed sandbox additions',
    (c) => {
      c(
        'preflight ok (drift, flags, secret markers, host env)',
        readJson<{ ok?: boolean }>(join(out, 'isolation', 'preflight.json'), {}).ok === true,
      );
      c(
        'compose lint ok',
        readJson<{ composeLint?: string }>(join(out, 'isolation', 'compose-lint.json'), {}).composeLint ===
          'ok',
      );
      const r = readJson<{ ok?: boolean; missing?: string[]; extra?: string[] }>(
        join(out, 'isolation', 'runtime-env.json'),
        {},
      );
      c('platform container env == production ∪ sandbox-only', r.ok === true, {
        missing: r.missing,
        extra: r.extra,
      });
    },
  ),
);
posts.push(
  post(
    'S-ISO-D',
    'isolation layer D',
    'Canaries: every simulated request known and contract-valid; reseller only via the proxy; no unknown DNS name',
    'zero unknown routes/hosts, zero invalid platform requests, every rc request tunnelled, every CONNECT to the rc host with valid auth',
    (c) => {
      const ledger = lines<{
        host: string;
        route: string;
        reqOk: boolean;
        unknown?: boolean;
        viaTunnel?: boolean;
        fault?: string;
        issues?: string[];
        keys: Record<string, string>;
      }>(join(out, 'sims', 'ledger.scrubbed.jsonl'));
      c('ledger not empty', ledger.length > 0, ledger.length);
      const unknown = ledger.filter((e) => e.unknown);
      c(
        'zero requests to unknown hosts/routes',
        unknown.length === 0,
        unknown.slice(0, 5).map((e) => `${e.host} ${e.route}`),
      );
      const invalid = ledger.filter((e) => !e.reqOk && e.host !== 'rc-proxy');
      c(
        'every request the platform sent matched its contract',
        invalid.length === 0,
        invalid.slice(0, 5).map((e) => ({ host: e.host, route: e.route, issues: e.issues })),
      );
      const rcDirect = ledger.filter((e) => e.host === 'rc' && !e.viaTunnel);
      c('reseller provider reached only through the proxy tunnel', rcDirect.length === 0, rcDirect.length);
      const connects = ledger.filter((e) => e.host === 'rc-proxy');
      // A full run (no E2E_SCENARIOS filter) always talks to the reseller provider through the proxy.
      if (!process.env.E2E_SCENARIOS)
        c(
          'reseller traffic and proxy CONNECTs recorded (not empty)',
          connects.length > 0 && ledger.some((e) => e.host === 'rc'),
          connects.length,
        );
      c(
        'every CONNECT targeted the reseller host with valid credentials',
        connects.every((e) => e.keys.target === 'rc.sandbox.test:443' && (e.reqOk || e.fault === 'bad_auth')),
        connects.filter((e) => !e.reqOk && e.fault !== 'bad_auth').length,
      );
      const dns = lines<{ name: string; unknown: boolean }>(join(out, 'sims', 'dns.jsonl'));
      c('DNS query log recorded (not empty)', dns.length > 0, dns.length);
      const unknownDns = [...new Set(dns.filter((d) => d.unknown).map((d) => d.name))];
      c('zero DNS queries for names outside the sandbox', unknownDns.length === 0, unknownDns.slice(0, 10));
    },
  ),
);

// ---------------------------------------------------------------- merge
const phases = ['default', 'variant']
  .map((p) =>
    readJson<{ results?: Result[]; mutations?: unknown[]; startedAt?: string; finishedAt?: string } | null>(
      join(out, 'runner', `report-${p}.json`),
      null,
    ),
  )
  .filter((x): x is NonNullable<typeof x> => x !== null);
const runnerResults = phases.flatMap((p) => p.results ?? []);
const t1Status = Number(process.env.E2E_T1_STATUS ?? '0');
const t1 = post('T1', 'contracts', 'T1 contract tests (vitest, no Docker)', 'pnpm e2e:contract green', (c) =>
  c('pnpm e2e:contract exit 0', t1Status === 0, t1Status),
);
t1.tier = 'T1';
const all = [t1, ...runnerResults, ...posts];
const strict = process.env.E2E_STRICT === '1';
const counts = all.reduce<Record<string, number>>(
  (m, r) => ({ ...m, [r.result]: (m[r.result] ?? 0) + 1 }),
  {},
);
const missingPhases = ['default', 'variant'].filter(
  (p) => !existsSync(join(out, 'runner', `report-${p}.json`)),
);

let gitSha = 'unknown';
let dirty = true;
try {
  gitSha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  dirty = execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim().length > 0;
} catch {
  // not a git checkout
}
const images = read(join(out, 'isolation', 'image-ids.txt'))
  .split('\n')
  .filter(Boolean);
const report = {
  runId,
  gitSha,
  dirty,
  images: { platform: images[0] ?? null, tools: images[1] ?? null, postgres: images[2] ?? null },
  durations: readJson(join(out, 'isolation', 'durations.json'), {}),
  counts,
  strict,
  missingPhases,
  // Variants (sandbox-only phase file): DATABASE_SSL=true with the image's own certificate.
  dbSsl: read(join(runDir, 'env', 'phase.env')).includes('DATABASE_SSL=true'),
  migrateStatus: Number(process.env.E2E_MIGRATE_STATUS ?? '0'),
  seedStatus: Number(process.env.E2E_SEED_STATUS ?? '0'),
  mutations: phases.flatMap((p) => p.mutations ?? []),
  scenarios: all,
};
writeFileSync(join(reportDir, 'report.json'), JSON.stringify(report, null, 2));

const md = [
  `# E2E sandbox run ${runId}`,
  '',
  `git ${gitSha.slice(0, 12)}${dirty ? ' (dirty)' : ''}${report.dbSsl ? ' · DATABASE_SSL=true variant' : ''} · ${Object.entries(
    counts,
  )
    .map(([k, v]) => `${k} ${v}`)
    .join(' · ')}${missingPhases.length ? ` · MISSING PHASES: ${missingPhases.join(', ')}` : ''}`,
  '',
  '| Id | Phase | Ref | Declared | Result | Reason |',
  '| --- | --- | --- | --- | --- | --- |',
  ...all.map(
    (r) =>
      `| ${r.id} | ${r.phase} | ${r.ref} | ${r.declared} | **${r.result}** | ${r.reason.replace(/\|/g, '/').slice(0, 300)} |`,
  ),
  '',
].join('\n');
writeFileSync(join(reportDir, 'report.md'), md);
// Scrubbed sim ledger and guard records for triage (no secrets, no clear e-mail addresses).
for (const f of [
  'sims/ledger.scrubbed.jsonl',
  'sims/dns.jsonl',
  'guard/egress-violations.jsonl',
  'guard/probe.jsonl',
]) {
  const src = join(out, f);
  if (existsSync(src)) writeFileSync(join(reportDir, f.replace('/', '-')), readFileSync(src));
}
// Container logs (stdout + stderr) for triage, only when S-LOG-01 found no secret and no clear e-mail in them.
if (posts.find((r) => r.id === 'S-LOG-01')?.result === 'pass' && existsSync(join(out, 'logs'))) {
  mkdirSync(join(reportDir, 'logs'), { recursive: true });
  for (const f of readdirSync(join(out, 'logs')))
    writeFileSync(join(reportDir, 'logs', f), readFileSync(join(out, 'logs', f)));
}

const failed = all.some((r) => r.result === 'fail') || missingPhases.length > 0;
const xpass = all.some((r) => r.result === 'xpass');
if (xpass)
  console.error(
    `WARN: unexpected pass of an expected-fail checkpoint (${all
      .filter((r) => r.result === 'xpass')
      .map((r) => r.id)
      .join(', ')}): remove its known-bug mark.`,
  );
console.error(`e2e: ${JSON.stringify(counts)}`);
process.exit(failed || (strict && xpass) ? 1 : 0);
