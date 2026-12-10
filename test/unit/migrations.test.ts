import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR, migrationChecksum } from '../../src/adapters/postgres/db.js';

/**
 * Review 2026-12-01 (second pass, M-1): migrations are append-only. Every NNN_*.sql file must be listed
 * in migrations/checksums.json with its sha256; editing an existing migration breaks this test (and
 * `migrate()` refuses to run against a database where the edited file was already applied).
 */
describe('M-1 migrations are frozen once committed', () => {
  const manifest = JSON.parse(readFileSync(join(MIGRATIONS_DIR, 'checksums.json'), 'utf8')) as Record<
    string,
    string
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
