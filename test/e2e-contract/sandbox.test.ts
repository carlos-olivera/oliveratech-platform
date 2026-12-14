import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { namesFile, parseEnvFile, PLATFORM_SECRET_NAMES } from '../../e2e/scripts/preflight.js';
import { EXISTING_TENANT_MX, recordsFor, suiteMxDomains } from '../../e2e/sims/dns.js';
import { loadConfig } from '../../src/config/env.js';
import { createWorkspacePlugin } from '../../src/products/workspace/index.js';

const E2E = fileURLToPath(new URL('../../e2e/', import.meta.url));
const GUARD = `${E2E}guard/egress-guard.mjs`;
const env = (f: string) => parseEnvFile(readFileSync(`${E2E}config/${f}`, 'utf8'));
const prodNames = namesFile(`${E2E}config/production-env-names.txt`);

/** Fake dummy secrets of the right shape (what run.sh generates per run). */
const DUMMIES: Record<string, string> = {
  DATABASE_URL: 'postgres://oat_app:e2esandboxx@postgres.railway.internal:5432/railway',
  KAIA_PAY_API_KEY: 'pbk_test_e2esandbox0000',
  KAIA_PAY_WEBHOOK_SECRET: 'whsec_e2esandbox000000000',
  OT_RC_API_KEY: 'e2esandbox-000000000000',
  OT_RC_PROXY_URL: 'http://e2e:e2esandbox0@rc-proxy.sandbox.test:3128',
  OT_RC_LIMITS_ADMIN_TOKEN: 'e2esandbox-limits-0000000000000000000000',
  OT_FINANCE_RELEASE_TOKEN: 'e2esandbox-release-000000000000000000000',
  OT_GROKBOT_FINANCE_WEBHOOK_SECRET: 'e2esandbox-finance-00000000000000000000',
  POSTHOG_API_KEY: 'phc_e2esandbox0000',
  ANALYTICS_PSEUDONYM_KEY: 'e2esandbox-pseudonym-00000000000000000000',
  AUTH_CODE_PEPPER: 'e2esandbox-pepper-0000000000000000000000',
  RESEND_API_KEY: 're_e2esandbox0000',
  RESEND_WEBHOOK_SECRET: `whsec_${Buffer.from('e2esandbox:000000000000000000').toString('base64')}`,
  WHATSAPP_ACCESS_TOKEN: 'e2esandbox0000000000000000000000000000',
  WHATSAPP_APP_SECRET: 'e2esandbox-app-0000',
  WHATSAPP_VERIFY_TOKEN: 'e2esandbox-verify-00',
  ELEVENLABS_WEBHOOK_SECRET: 'e2esandbox-el-000000',
};

describe('sandbox environment (same checks as the run preflight, fast)', () => {
  it('lists the 86 production variable names once, sorted', () => {
    expect(prodNames).toHaveLength(86);
    expect([...prodNames].sort()).toEqual(prodNames);
  });

  it('committed values ∪ generated secrets == the production names, exactly', () => {
    const keys = new Set([...env('platform.sandbox.env').keys(), ...PLATFORM_SECRET_NAMES]);
    expect([...keys].sort()).toEqual([...prodNames].sort());
    expect(Object.keys(DUMMIES).sort()).toEqual([...PLATFORM_SECRET_NAMES].sort());
  });

  it('sandbox-only additions are all listed with a reason', () => {
    const listed = new Set(namesFile(`${E2E}config/sandbox-only-env-names.txt`));
    for (const k of env('platform.sandbox-only.env').keys()) expect(listed.has(k), k).toBe(true);
  });

  it('known production flags have their production value', () => {
    const committed = env('platform.sandbox.env');
    for (const [k, v] of env('production-flags.txt')) expect(committed.get(k), k).toBe(v);
  });

  it('the production config validation (NODE_ENV=production superRefine) accepts the sandbox environment', () => {
    const all = {
      ...Object.fromEntries(env('platform.sandbox.env')),
      ...Object.fromEntries(env('platform.sandbox-only.env')),
      ...DUMMIES,
    };
    const c = loadConfig(all);
    expect(c.NODE_ENV).toBe('production');
    expect(c.WHATSAPP_GRAPH_BASE_URL).toBe('https://graph.sandbox.test');
  });
});

describe('DNS simulator conventions', () => {
  it('maps sandbox names to loopback service addresses and customer zones by label', () => {
    expect(recordsFor('postgres.railway.internal')?.length).toBe(1);
    expect(recordsFor('api.sandbox.test')?.length).toBe(1);
    expect(recordsFor('nodns-a.ejemplo-e2e.test')).toBeNull();
    expect(recordsFor('a.ejemplo-e2e.test')?.length).toBe(3);
    expect(recordsFor('example.com')).toBeUndefined();
  });

  it('the production MX suffixes detect the simulator suite MX (xfer- or marked domains) and nothing else', async () => {
    // MX rdata: 2-byte preference + uncompressed name.
    const mxOf = (name: string) =>
      (recordsFor(name) ?? [])
        .filter((r) => r.type === 15)
        .map((r) => {
          const labels: string[] = [];
          for (let o = 2; r.data[o]; o += 1 + (r.data[o] as number))
            labels.push(r.data.subarray(o + 1, o + 1 + (r.data[o] as number)).toString('ascii'));
          return labels.join('.');
        });
    const suffixes = String(env('platform.sandbox.env').get('WORKSPACE_EXISTING_TENANT_MX_SUFFIXES')).split(
      ',',
    );
    expect(suffixes).toEqual(['google.com', 'googlemail.com']);
    const plugin = createWorkspacePlugin({
      dns: {
        resolveMx: async (d) => mxOf(d),
        resolveTxt: async () => ['v=spf1'],
        resolveNs: async () => ['ns1'],
      },
      wholesaler: {} as never,
      existingTenantMxSuffixes: suffixes,
    });
    expect(mxOf('xfer-a.ejemplo-e2e.test')).toEqual([EXISTING_TENANT_MX]);
    const xfer = await plugin.checkEligibility({ domain: 'xfer-a.ejemplo-e2e.test' } as never);
    expect(xfer.eligible).toBe(false);
    expect(xfer.reasons).toContain('google_mx_manual_review');
    expect((await plugin.checkEligibility({ domain: 'own-a.ejemplo-e2e.test' } as never)).eligible).toBe(
      true,
    );
    suiteMxDomains.add('own-a.ejemplo-e2e.test');
    try {
      expect(mxOf('own-a.ejemplo-e2e.test')).toEqual([EXISTING_TENANT_MX]);
    } finally {
      suiteMxDomains.delete('own-a.ejemplo-e2e.test');
    }
  });
});

describe('egress guard (layer B)', () => {
  const run = (code: string, extra: Record<string, string> = {}) => {
    try {
      const out = execFileSync(process.execPath, [`--import=${GUARD}`, '--input-type=module', '-e', code], {
        env: {
          PATH: process.env.PATH ?? '',
          OT_E2E_SANDBOX: '1',
          OT_E2E_ALLOWED_HOSTS: '*.sandbox.test',
          OT_E2E_SERVICE: 't1',
          ...extra,
        },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { code: 0, out };
    } catch (e) {
      const err = e as { status: number; stdout: string };
      return { code: err.status, out: err.stdout };
    }
  };

  it('fails closed without the sandbox flag, with an allow-list entry outside the sandbox, or a real host in the environment', () => {
    expect(run('1', { OT_E2E_SANDBOX: '' }).code).toBe(70);
    expect(run('1', { OT_E2E_ALLOWED_HOSTS: '*.example.com' }).code).toBe(70);
    expect(run('1', { KAIA_PAY_BASE_URL: 'https://api.pay.kaialatam.com' }).code).toBe(70);
    expect(run('1', { OT_E2E_REQUIRED_URL_VARS: 'RESEND_API_BASE_URL' }).code).toBe(70);
    expect(
      run('1', { WEB_ALLOWED_ORIGIN_PATTERN: '^https://[a-z0-9-]+\\.preview\\.sandbox\\.test$' }).code,
    ).toBe(0);
  });

  it('checks every URL of a list-valued variable and refuses non-host authorities outside *_PATTERN variables', () => {
    expect(
      run('1', { WEB_ALLOWED_ORIGINS: 'https://www.sandbox.test,https://cuenta.sandbox.test' }).code,
    ).toBe(0);
    expect(
      run('1', { WEB_ALLOWED_ORIGINS: 'https://www.sandbox.test,https://api.pay.kaialatam.com' }).code,
    ).toBe(70);
    expect(run('1', { ANALYTICS_RELAY_ORIGINS: 'https://www.sandbox.test;https://posthog.com' }).code).toBe(
      70,
    );
    expect(run('1', { SOME_URL: 'https://[a-z]+.example.com' }).code).toBe(70);
  });

  it('treats an empty socket path as a TCP connect and checks the peer of a connected UDP socket', () => {
    const r = run(
      "import net from 'node:net';" +
        "const code = await new Promise((res) => { const s = net.connect({ path: '', host: 'api.pay.kaialatam.com', port: 443 }); s.on('error', (e) => res(e.code)); s.on('connect', () => { s.destroy(); res('connected'); }); });" +
        'console.log(JSON.stringify({ code }));',
    );
    expect(JSON.parse(r.out.trim())).toEqual({ code: 'E2E_EGRESS_REFUSED' });
    const udp = run(
      "import dgram from 'node:dgram';" +
        "const s = dgram.createSocket('udp4'); let out; try { s.connect(53, '192.0.2.1'); out = 'connected'; } catch (e) { out = e.code; }" +
        's.close(); console.log(JSON.stringify({ out }));',
      { OT_E2E_GUARD_MODE: 'sims' },
    );
    expect(JSON.parse(udp.out.trim())).toEqual({ out: 'E2E_EGRESS_REFUSED' });
  });

  it('refuses connections and lookups outside the allow list before any packet or DNS query', () => {
    const r = run(
      "import net from 'node:net'; import dns from 'node:dns/promises';" +
        "const c = (h, p) => new Promise((res) => { const s = net.connect(p, h); s.on('error', (e) => res(e.code)); s.on('connect', () => { s.destroy(); res('connected'); }); });" +
        "const out = { real: await c('api.openai.com', 443), ip: await c('192.0.2.1', 443), lookup: await dns.lookup('example.com').then(() => 'resolved', (e) => e.code) };" +
        'console.log(JSON.stringify(out));',
    );
    expect(JSON.parse(r.out.trim())).toEqual({
      real: 'E2E_EGRESS_REFUSED',
      ip: 'E2E_EGRESS_REFUSED',
      lookup: 'ENOTFOUND',
    });
  });
});
