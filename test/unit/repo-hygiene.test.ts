import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'coverage']);
const SKIP_FILES = new Set(['pnpm-lock.yaml']);

function files(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name) || SKIP_FILES.has(name)) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) {
      // The private KB corpus is git-ignored and never scanned/committed.
      if (relative(ROOT, p) === join('kb', 'private')) continue;
      out.push(...files(p));
    } else if (st.size < 2_000_000) out.push(p);
  }
  return out;
}

const all = files(ROOT).map((p) => ({ path: relative(ROOT, p), text: readFileSync(p, 'utf8') }));

describe('repository hygiene (public repo)', () => {
  it('never references the legacy provider host', () => {
    const legacy = new RegExp(['pay', 'bo'].join('-'), 'i');
    const hits = all.filter((f) => legacy.test(f.text)).map((f) => f.path);
    expect(hits).toEqual([]);
  });

  it('contains no real-looking secrets or private keys', () => {
    const patterns: Array<[string, RegExp]> = [
      ['live API key', /pbk_live_(?!REPLACE_ME)[A-Za-z0-9]{8,}/],
      ['private key block', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
      ['cloud access key', /AKIA[0-9A-Z]{16}/],
      ['generic bearer token in config', /Authorization:\s*Bearer\s+(?!\$|<)[A-Za-z0-9._-]{20,}/],
    ];
    for (const [label, re] of patterns) {
      const hits = all.filter((f) => re.test(f.text)).map((f) => f.path);
      expect({ label, hits }).toEqual({ label, hits: [] });
    }
  });

  it('.env.example contains placeholders only', () => {
    const env = all.find((f) => f.path === '.env.example');
    expect(env).toBeDefined();
    for (const line of env!.text.split('\n')) {
      const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
      if (!m) continue;
      const [, key, value] = m;
      if (/(_KEY|SECRET|TOKEN|PASSWORD)(_|$)/.test(key!) && value)
        expect(`${key}=${value}`).toMatch(/REPLACE_ME|^[A-Z_]+=$/);
    }
    expect(env!.text).not.toMatch(/postgres:\/\/[^:]+:(?!REPLACE_ME|postgres@localhost)[^@\s]+@/);
  });

  it('the example price table is clearly marked as fictitious', () => {
    const prices = all.find((f) => f.path === join('config', 'prices.example.json'));
    expect(prices?.text).toMatch(/EXAMPLE \/ FICTITIOUS/);
  });

  it('the retired pending-balance invoice sentence appears nowhere (code, docs, KB, tests)', () => {
    const retired = new RegExp(['Tu factura', 'te llega', 'hoy'].join(' '));
    expect(all.filter((f) => retired.test(f.text)).map((f) => f.path)).toEqual([]);
  });

  it('every example KB document is marked as an example', () => {
    const kb = all.filter(
      (f) =>
        f.path.startsWith(join('kb', 'examples')) && f.path.endsWith('.md') && !f.path.endsWith('README.md'),
    );
    expect(kb.length).toBeGreaterThan(5);
    for (const f of kb) expect(f.text).toMatch(/EJEMPLO|EXAMPLE|FICTICIO|FICTITIOUS/);
  });
});
