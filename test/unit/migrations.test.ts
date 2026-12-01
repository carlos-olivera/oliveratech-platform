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

  it('M-1: migration numbers are contiguous and start at 001', () => {
    files.forEach((f, i) => expect(f.slice(0, 3)).toBe(String(i + 1).padStart(3, '0')));
  });
});
