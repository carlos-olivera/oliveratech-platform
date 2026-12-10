import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

export type Queryable = Pick<pg.Pool | pg.PoolClient, 'query'>;

export function createPool(opts: {
  connectionString: string;
  ssl?: boolean;
  max?: number;
  searchPath?: string;
}): pg.Pool {
  return new pg.Pool({
    connectionString: opts.connectionString,
    ssl: opts.ssl ? { rejectUnauthorized: true } : undefined,
    max: opts.max ?? 10,
    ...(opts.searchPath ? { options: `-c search_path=${opts.searchPath},public` } : {}),
    statement_timeout: 15_000,
    idle_in_transaction_session_timeout: 30_000,
  });
}

/** Default migrations directory (repo root /migrations), valid from both src/ and dist/. */
export const MIGRATIONS_DIR = fileURLToPath(new URL('../../../migrations/', import.meta.url));

export const migrationChecksum = (sql: string): string =>
  createHash('sha256').update(sql.replace(/\r\n/g, '\n'), 'utf8').digest('hex');

export class MigrationTamperedError extends Error {}

/**
 * Reviewed superseded checksums from `<dir>/checksums.json` (`_superseded`: file → old sha256 list). An
 * applied migration whose recorded sha256 is listed there for that file was later edited in a reviewed,
 * comment/content-only way: it counts as applied and its stored checksum is left as it is (no DB write).
 * A missing or unreadable manifest (custom test dirs) means no superseded checksums.
 */
export async function readSupersededChecksums(dir: string): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  let manifest: unknown;
  try {
    manifest = JSON.parse(await readFile(`${dir}${dir.endsWith('/') ? '' : '/'}checksums.json`, 'utf8'));
  } catch {
    return out;
  }
  const sup = (manifest as { _superseded?: unknown } | null)?._superseded;
  if (!sup || typeof sup !== 'object' || Array.isArray(sup)) return out;
  for (const [file, shas] of Object.entries(sup as Record<string, unknown>)) {
    if (!Array.isArray(shas)) continue;
    out.set(
      file,
      new Set(shas.filter((x): x is string => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x))),
    );
  }
  return out;
}

/**
 * Applies pending `NNN_*.sql` migrations in order, each in its own transaction. Applied migrations
 * are immutable: their sha256 is recorded, and a later edit of an applied file aborts the run (schema
 * changes must be new migration files). Only exception: a recorded sha256 listed for that file under
 * `_superseded` in checksums.json (reviewed cosmetic edit) is accepted and never rewritten.
 */
export async function migrate(pool: pg.Pool, dir = MIGRATIONS_DIR): Promise<string[]> {
  await pool.query(
    'CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
  );
  await pool.query('ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum text');
  const files = (await readdir(dir)).filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f)).sort();
  const applied = new Map(
    (
      await pool.query<{ version: string; checksum: string | null }>(
        'SELECT version, checksum FROM schema_migrations',
      )
    ).rows.map((r) => [r.version, r.checksum]),
  );
  const superseded = await readSupersededChecksums(dir);
  const done: string[] = [];
  for (const f of files) {
    const sql = await readFile(`${dir}${dir.endsWith('/') ? '' : '/'}${f}`, 'utf8');
    const sum = migrationChecksum(sql);
    if (applied.has(f)) {
      const recorded = applied.get(f);
      if (recorded && recorded !== sum && !superseded.get(f)?.has(recorded)) {
        throw new MigrationTamperedError(
          `Migration ${f} was modified after being applied; never edit applied migrations — add a new NNN_*.sql file`,
        );
      }
      if (!recorded)
        await pool.query('UPDATE schema_migrations SET checksum = $2 WHERE version = $1', [f, sum]);
      continue;
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)', [f, sum]);
      await client.query('COMMIT');
      done.push(f);
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }
  return done;
}
