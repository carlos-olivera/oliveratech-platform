import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MIGRATIONS_DIR,
  migrate,
  MigrationTamperedError,
  migrationChecksum,
} from '../../src/adapters/postgres/db.js';

/**
 * Review 2026-12-01 (second pass, M-1): migrations are append-only. Every NNN_*.sql file must be listed
 * in migrations/checksums.json with its sha256; editing an existing migration breaks this test (and
 * `migrate()` refuses to run against a database where the edited file was already applied).
 */
describe('M-1 migrations are frozen once committed', () => {
  const manifest = JSON.parse(readFileSync(join(MIGRATIONS_DIR, 'checksums.json'), 'utf8')) as Record<
    string,
    unknown
  >;
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f))
    .sort();

  it('M-1: every migration has a recorded checksum and no entry is orphaned', () => {
    const listed = Object.keys(manifest)
      .filter((k) => !k.startsWith('_'))
      .sort();
    expect(listed).toEqual(files);
  });

  it.each(files)('M-1: %s matches its frozen checksum', (f) => {
    expect(migrationChecksum(readFileSync(join(MIGRATIONS_DIR, f), 'utf8'))).toBe(manifest[f]);
  });

  it('M-1: `_superseded` maps existing files to lists of old sha256 values (never the current one)', () => {
    const sup = manifest._superseded as Record<string, unknown>;
    expect(sup && typeof sup === 'object' && !Array.isArray(sup)).toBe(true);
    for (const [f, shas] of Object.entries(sup)) {
      expect(files).toContain(f);
      expect(Array.isArray(shas) && shas.length > 0).toBe(true);
      for (const sha of shas as unknown[]) {
        expect(sha).toMatch(/^[0-9a-f]{64}$/);
        expect(sha).not.toBe(manifest[f]);
      }
    }
    for (const k of Object.keys(manifest).filter((x) => x.startsWith('_')))
      expect(['_notice', '_superseded']).toContain(k);
  });

  /**
   * Numbers start at 001, strictly increase and never repeat. Gaps are allowed: a number can be reserved by
   * an unmerged branch (007 while 008_rc_balance.sql landed first). `migrate()` applies every file not
   * recorded yet, in name order, so a lower number merged later is still applied — such a migration must
   * not depend on higher-numbered ones.
   */
  it('M-1: migration numbers start at 001, are unique and increasing (gaps allowed)', () => {
    const numbers = files.map((f) => Number(f.slice(0, 3)));
    expect(numbers[0]).toBe(1);
    numbers.forEach((n, i) => {
      if (i > 0) expect(n).toBeGreaterThan(numbers[i - 1] as number);
    });
  });
});

/** Minimal `schema_migrations` double: records versions/checksums and every UPDATE it receives. */
function fakePool(recorded: Record<string, string | null>) {
  const rows = new Map(Object.entries(recorded));
  const updates: unknown[][] = [];
  const executed: string[] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    if (sql.startsWith('SELECT version, checksum'))
      return { rows: [...rows].map(([version, checksum]) => ({ version, checksum })) };
    if (sql.startsWith('UPDATE schema_migrations')) {
      updates.push(params);
      rows.set(params[0] as string, params[1] as string);
    } else if (sql.startsWith('INSERT INTO schema_migrations')) {
      rows.set(params[0] as string, params[1] as string);
    } else if (
      !/^(CREATE TABLE IF NOT EXISTS schema_migrations|ALTER TABLE schema_migrations|BEGIN|COMMIT|ROLLBACK)/.test(
        sql,
      )
    ) {
      executed.push(sql);
    }
    return { rows: [] };
  };
  const pool = { query, connect: async () => ({ query, release: () => undefined }) } as unknown as pg.Pool;
  return { pool, rows, updates, executed };
}

describe('migrate(): reviewed superseded checksums', () => {
  const OLD = 'SELECT 1; -- old comment naming something private\n';
  const NEW = 'SELECT 1; -- neutral comment\n';
  let dir = '';
  const setup = (manifest: unknown | null) => {
    dir = mkdtempSync(join(tmpdir(), 'mig-'));
    writeFileSync(join(dir, '001_a.sql'), NEW);
    if (manifest !== null) writeFileSync(join(dir, 'checksums.json'), JSON.stringify(manifest));
    return dir;
  };
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = '';
  });

  it('an applied file whose recorded sha is listed as superseded counts as applied; checksum untouched', async () => {
    setup({ '001_a.sql': migrationChecksum(NEW), _superseded: { '001_a.sql': [migrationChecksum(OLD)] } });
    const db = fakePool({ '001_a.sql': migrationChecksum(OLD) });
    expect(await migrate(db.pool, dir)).toEqual([]);
    expect(db.updates).toEqual([]);
    expect(db.executed).toEqual([]);
    expect(db.rows.get('001_a.sql')).toBe(migrationChecksum(OLD));
  });

  it('any other mismatch still throws MigrationTamperedError (wrong file, unlisted sha, no manifest)', async () => {
    const other = migrationChecksum('SELECT 2;\n');
    setup({ '001_a.sql': migrationChecksum(NEW), _superseded: { '001_b.sql': [migrationChecksum(OLD)] } });
    await expect(migrate(fakePool({ '001_a.sql': migrationChecksum(OLD) }).pool, dir)).rejects.toBeInstanceOf(
      MigrationTamperedError,
    );
    rmSync(dir, { recursive: true, force: true });
    setup({ _superseded: { '001_a.sql': [migrationChecksum(OLD)] } });
    await expect(migrate(fakePool({ '001_a.sql': other }).pool, dir)).rejects.toBeInstanceOf(
      MigrationTamperedError,
    );
    rmSync(dir, { recursive: true, force: true });
    setup(null);
    await expect(migrate(fakePool({ '001_a.sql': migrationChecksum(OLD) }).pool, dir)).rejects.toBeInstanceOf(
      MigrationTamperedError,
    );
  });

  it('a missing or malformed manifest is not an error: matching or new files apply as before', async () => {
    setup(null);
    const db = fakePool({});
    expect(await migrate(db.pool, dir)).toEqual(['001_a.sql']);
    expect(db.rows.get('001_a.sql')).toBe(migrationChecksum(NEW));
    rmSync(dir, { recursive: true, force: true });
    setup({ _superseded: ['not', 'an', 'object'] });
    expect(await migrate(fakePool({ '001_a.sql': migrationChecksum(NEW) }).pool, dir)).toEqual([]);
  });

  it('the real manifest accepts the pre-scrub checksums of 008 and 009', async () => {
    const manifest = JSON.parse(readFileSync(join(MIGRATIONS_DIR, 'checksums.json'), 'utf8')) as {
      _superseded: Record<string, string[]>;
    };
    const applied = Object.fromEntries(
      readdirSync(MIGRATIONS_DIR)
        .filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f))
        .map((f) => [
          f,
          manifest._superseded[f]?.[0] ?? migrationChecksum(readFileSync(join(MIGRATIONS_DIR, f), 'utf8')),
        ]),
    );
    expect(applied['008_rc_balance.sql']).toBe(
      'ad52e43c4eb021e9829b95aacc3012d1103cd0f7d8e0abcf2b18160a910342ff',
    );
    expect(applied['009_rc_limits.sql']).toBe(
      '9d2effc1543be3508f469570c18a365acae74dc63611a2da6a8f7f19a041200b',
    );
    const db = fakePool(applied);
    expect(await migrate(db.pool)).toEqual([]);
    expect(db.updates).toEqual([]);
  });
});
