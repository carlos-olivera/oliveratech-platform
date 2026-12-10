import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeResellerProviderClient } from '../../src/adapters/reseller-provider/fake-client.js';
import {
  createPool,
  migrate,
  MigrationTamperedError,
  migrationChecksum,
  MIGRATIONS_DIR,
} from '../../src/adapters/postgres/db.js';
import { createPgRepos, pgTx } from '../../src/adapters/postgres/repos.js';
import { ManualClock } from '../../src/domain/clock.js';
import { createHarness, type Harness, TEST_FX } from '../helpers/harness.js';

/**
 * Migration 009 and the DB-backed reseller provider caps / FX rate on Postgres: no seeded rate on a new
 * install, the reviewed superseded checksum of the pre-scrub 009 (an install that applied it keeps working),
 * the append-only audit trigger, constraints, serialization of concurrent changes across two service
 * instances (one database), the once-only revert of an expired temporary raise, the ≤ 5 s cache across
 * replicas, and parity with the in-memory adapter. Runs only with DATABASE_URL; every scenario gets a fresh
 * schema dropped afterwards.
 */
const DATABASE_URL = process.env.DATABASE_URL;
const who = { reason: 'El propietario lo pidió en el chat', requestedBy: 'Owner (test) via OliveraTech CEO' };
const T0 = '2026-03-10T12:00:00.000Z';

describe.skipIf(!DATABASE_URL)('Reseller provider caps and FX rate on Postgres (integration)', () => {
  const run = randomBytes(4).toString('hex');
  let admin: pg.Pool;
  const pools: pg.Pool[] = [];
  const schemas: string[] = [];
  let n = 0;

  beforeAll(() => {
    admin = createPool({ connectionString: DATABASE_URL as string, max: 2 });
  });

  afterAll(async () => {
    for (const p of pools) await p.end();
    for (const s of schemas) await admin?.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
    await admin?.end();
  });

  async function freshPool(dir = MIGRATIONS_DIR) {
    const schema = `it_rcl_${run}_${++n}`;
    schemas.push(schema);
    await admin.query(`CREATE SCHEMA ${schema}`);
    const pool = createPool({ connectionString: DATABASE_URL as string, searchPath: schema, max: 12 });
    pools.push(pool);
    await migrate(pool, dir);
    return pool;
  }

  const pgHarness = (pool: pg.Pool, clock: ManualClock, seedKb = false) =>
    createHarness({
      repos: createPgRepos(pool, { pool, inTx: false }),
      tx: pgTx(pool),
      clock,
      seedKb,
      rc: { client: new FakeResellerProviderClient(0), maxOrderUsdMinor: 100_00, maxDayUsdMinor: 400_00 },
    });
  const rcOf = (h: Harness) => h.services.rc!;

  it('009: no seeded rate on a new install (idempotent re-run), append-only audit, constraints', async () => {
    const pool = await freshPool();
    expect((await pool.query('SELECT count(*)::int AS c FROM rc_fx_rate')).rows[0]?.c).toBe(0);
    expect((await pool.query('SELECT count(*)::int AS c FROM rc_admin_audit')).rows[0]?.c).toBe(0);
    // Re-runnable: applying the file again changes nothing.
    await pool.query(await readFile(join(MIGRATIONS_DIR, '009_rc_limits.sql'), 'utf8'));
    expect((await pool.query('SELECT count(*)::int AS c FROM rc_admin_audit')).rows[0]?.c).toBe(0);
    expect((await pool.query('SELECT count(*)::int AS c FROM rc_fx_rate')).rows[0]?.c).toBe(0);
    // Without a stored rate the app uses the env fallback.
    const h = await createHarness({
      repos: createPgRepos(pool, { pool, inTx: false }),
      tx: pgTx(pool),
      clock: new ManualClock(T0),
      seedKb: false,
      rc: { client: new FakeResellerProviderClient(0), seedFx: false },
    });
    expect((await rcOf(h).limits.effective()).fx).toMatchObject({
      source: 'env_fallback',
      rateMicros: TEST_FX.rateMicros,
    });
    await pool.query(
      `INSERT INTO rc_admin_audit (id, request_id, kind, new_value, requested_by, reason, actor, created_at)
       VALUES ('rcadm_fixture', 'fixture', 'limits', '{}'::jsonb, 'test', 'fixture', 'cli', now())`,
    );
    // Append-only audit.
    await expect(pool.query(`UPDATE rc_admin_audit SET reason = 'x'`)).rejects.toThrow(/append-only/);
    await expect(pool.query(`DELETE FROM rc_admin_audit`)).rejects.toThrow(/append-only/);
    await expect(pool.query(`TRUNCATE rc_admin_audit CASCADE`)).rejects.toThrow(/append-only/);
    // Constraints: order ≤ day, positive, previous values paired with effective_until, https source.
    const lim = (
      order: number,
      day: number,
      until: string | null = null,
      prevO: number | null = null,
      prevD: number | null = null,
    ) =>
      pool.query(
        `INSERT INTO rc_limits (id, max_order_usd_minor, max_day_usd_minor, effective_until, previous_order_usd_minor,
           previous_day_usd_minor, updated_at, audit_id) VALUES (1, $1, $2, $3, $4, $5, now(), 'rcadm_fixture')`,
        [order, day, until, prevO, prevD],
      );
    await expect(lim(500, 400)).rejects.toThrow();
    await expect(lim(0, 400)).rejects.toThrow();
    await expect(lim(100, 400, null, 50, 60)).rejects.toThrow();
    await expect(lim(100, 400, '2026-03-11T00:00:00Z')).rejects.toThrow();
    await expect(lim(100, 400)).resolves.toBeTruthy();
    await expect(
      pool.query(
        `INSERT INTO rc_fx_rate (pair, rate, source_url, rate_date, updated_at, audit_id) VALUES ('USD/EUR', 1, 'http://x.example', '2026-03-10', now(), 'rcadm_fixture')`,
      ),
    ).rejects.toThrow();
    await expect(
      pool.query(
        `INSERT INTO rc_alert_state (kind, last_sent_at) VALUES ('fx_stale', now()), ('autorenew_on', now())`,
      ),
    ).resolves.toBeTruthy();
  });

  it('concurrent changes from two instances serialize on the lock; same request id applies once', async () => {
    const pool = await freshPool();
    const clock = new ManualClock(T0);
    const h1 = await pgHarness(pool, clock);
    const h2 = await pgHarness(pool, clock);
    const same = { orderUsd: '150', ...who, requestId: 'lim-same', actor: 'admin_endpoint' as const };
    const [a, b] = await Promise.all([rcOf(h1).limits.setLimits(same), rcOf(h2).limits.setLimits(same)]);
    expect([a.replayed, b.replayed].sort()).toEqual([false, true]);
    expect(a.audit_id).toBe(b.audit_id);
    expect(await h1.repos.rc.listAdminAudit(['limits'], 10)).toHaveLength(1);

    const [c, d] = await Promise.all([
      rcOf(h1).limits.setLimits({ orderUsd: '200', ...who, actor: 'cli' }),
      rcOf(h2).limits.setLimits({ dayUsd: '500', ...who, actor: 'cli' }),
    ]);
    const audit = (await h1.repos.rc.listAdminAudit(['limits'], 10)).reverse();
    expect(audit).toHaveLength(3);
    // Serialized: each change saw the previous one (no lost update).
    expect(audit[2]?.oldValue).toMatchObject({
      max_order_usd: (audit[1]?.newValue as Record<string, unknown>).max_order_usd,
      max_day_usd: (audit[1]?.newValue as Record<string, unknown>).max_day_usd,
    });
    expect(await h1.repos.rc.getLimits()).toMatchObject({
      maxOrderUsdMinor: 200_00,
      maxDayUsdMinor: 500_00,
    });
    expect([c.status, d.status]).toEqual(['ok', 'ok']);
    await Promise.all([rcOf(h1).flush(), rcOf(h2).flush()]);
    expect(h1.financeWebhook!.sent.length + h2.financeWebhook!.sent.length).toBe(3);
  });

  it('an expired temporary raise is reverted once across instances; the cache (≤ 5 s) converges', async () => {
    const pool = await freshPool();
    const clock = new ManualClock(T0);
    const h1 = await pgHarness(pool, clock);
    const h2 = await pgHarness(pool, clock);
    expect((await rcOf(h2).limits.effective()).caps.maxOrderMinor).toBe(100_000); // cached on h2
    await rcOf(h1).limits.setLimits({
      orderUsd: '250',
      dayUsd: '800',
      effectiveUntil: '2026-03-10T13:00:00.000Z',
      ...who,
      actor: 'admin_endpoint',
    });
    expect((await rcOf(h1).limits.effective()).caps.maxOrderMinor).toBe(250_000); // own process: at once
    expect((await rcOf(h2).limits.effective()).caps.maxOrderMinor).toBe(100_000); // other replica: cached
    clock.advanceMs(5_000);
    expect((await rcOf(h2).limits.effective()).caps.maxOrderMinor).toBe(250_000); // ≤ 5 s later
    clock.advanceHours(2);
    await Promise.all([
      rcOf(h1).limits.effective({ fresh: true }),
      rcOf(h2).limits.effective({ fresh: true }),
      rcOf(h1).limits.effective({ fresh: true }),
      rcOf(h2).limits.effective({ fresh: true }),
    ]);
    expect(await h1.repos.rc.listAdminAudit(['limits_revert_expired'], 10)).toHaveLength(1);
    expect(await h1.repos.rc.getLimits()).toMatchObject({
      maxOrderUsdMinor: 100_00,
      maxDayUsdMinor: 400_00,
      effectiveUntil: null,
    });
    await Promise.all([rcOf(h1).flush(), rcOf(h2).flush()]);
    const reverted = [...h1.financeWebhook!.sent, ...h2.financeWebhook!.sent].filter(
      (x) => x.event === 'rc.limits.reverted',
    );
    expect(reverted).toHaveLength(1);
  });

  it('FX on Postgres: exact numeric(12,6) round trip, guard, replay; parity with the in-memory adapter', async () => {
    const pool = await freshPool();
    const clock = new ManualClock(T0);
    const pgH = await pgHarness(pool, clock);
    const memH = await createHarness({
      clock: new ManualClock(T0),
      seedKb: false,
      rc: { client: new FakeResellerProviderClient(0), maxOrderUsdMinor: 100_00, maxDayUsdMinor: 400_00 },
    });
    const steps = async (h: Harness) => {
      const l = rcOf(h).limits;
      const out: unknown[] = [];
      const fxBase = {
        currencyPair: 'USD/BOB',
        sourceUrl: 'https://www.bcb.gob.bo/',
        rateDate: '2026-03-10',
        ...who,
        actor: 'cli' as const,
      };
      out.push(await l.setFx({ ...fxBase, rate: '10.345678', requestId: 'fx-1' }));
      out.push(await l.setFx({ ...fxBase, rate: '10.345678', requestId: 'fx-1' }));
      out.push(
        await l
          .setFx({ ...fxBase, rate: '12', requestId: 'fx-2' })
          .catch((e: Error & { code?: string }) => e.code),
      );
      out.push(await l.setLimits({ orderUsd: '133.33', ...who, actor: 'cli', requestId: 'lim-1' }));
      out.push(
        await l
          .setLimits({ orderUsd: '900.01', dayUsd: '1100', ...who, actor: 'cli' })
          .catch((e: Error & { code?: string }) => e.code),
      );
      out.push(
        await l.setLimits({
          dayUsd: '1500',
          effectiveUntil: '2026-03-11T12:00:00.000Z',
          ...who,
          actor: 'cli',
          requestId: 'lim-2',
        }),
      );
      const view = await l.limitsView();
      const fxView = await l.fxRateView();
      const strip = (v: unknown) =>
        JSON.parse(
          JSON.stringify(v, (k, x) => (k === 'audit_id' || k === 'id' || k === 'created_at' ? undefined : x)),
        );
      return strip({ out, view, fxView });
    };
    const [pgOut, memOut] = [await steps(pgH), await steps(memH)];
    expect(pgOut).toEqual(memOut);
    expect(pgOut.out[0]).toMatchObject({
      new: { rate: '10.345678' },
      effective_caps: { order_cap: '1034.56' },
    });
    expect(pgOut.out[2]).toBe('fx_change_too_large');
    expect(pgOut.out[4]).toBe('above_ceiling');
    expect((await pgH.repos.rc.getFxRate('USD/BOB'))?.rateMicros).toBe(10_345_678n);
  });

  it('an install that applied the pre-scrub 009 (with its seed) passes migrate() with the new file', async () => {
    // Temp copy of the migrations; 009 replaced by a stand-in "old" variant that also seeds a rate row (a
    // fictitious figure here) — the shape of an install migrated before the scrub.
    const dir = await mkdtemp(join(tmpdir(), 'ot-mig-'));
    try {
      await cp(MIGRATIONS_DIR, dir, { recursive: true });
      const current = await readFile(join(MIGRATIONS_DIR, '009_rc_limits.sql'), 'utf8');
      const old =
        current.replace('-- 009_rc_limits.sql', '-- 009_rc_limits.sql (pre-scrub stand-in)') +
        `INSERT INTO rc_admin_audit (id, request_id, kind, new_value, requested_by, reason, actor, created_at)
VALUES ('rcadm_old_seed', 'seed:old', 'fx_rate', '{"pair":"USD/BOB","rate":"10.00"}'::jsonb, 'seed', 'seed',
        'migration', now()) ON CONFLICT DO NOTHING;
INSERT INTO rc_fx_rate (pair, rate, source_url, rate_date, updated_at, audit_id)
VALUES ('USD/BOB', 10.000000, 'https://www.bcb.gob.bo/', DATE '2026-03-09', now(), 'rcadm_old_seed')
ON CONFLICT DO NOTHING;
`;
      const manifestOf = async () =>
        JSON.parse(await readFile(join(dir, 'checksums.json'), 'utf8')) as Record<string, unknown> & {
          _superseded: Record<string, string[]>;
        };
      await writeFile(join(dir, '009_rc_limits.sql'), old);
      const pool = await freshPool(dir);
      const recorded = async () =>
        (await pool.query(`SELECT checksum FROM schema_migrations WHERE version = '009_rc_limits.sql'`))
          .rows[0]?.checksum as string;
      expect(await recorded()).toBe(migrationChecksum(old));
      await writeFile(join(dir, '009_rc_limits.sql'), current);
      // Not listed as superseded: the edit is refused.
      await expect(migrate(pool, dir)).rejects.toBeInstanceOf(MigrationTamperedError);
      // Listed (reviewed): accepted, nothing applied or rewritten, the existing rate row is untouched.
      const manifest = await manifestOf();
      manifest._superseded['009_rc_limits.sql'] = [migrationChecksum(old)];
      await writeFile(join(dir, 'checksums.json'), JSON.stringify(manifest));
      expect(await migrate(pool, dir)).toEqual([]);
      expect(await migrate(pool, dir)).toEqual([]);
      expect(await recorded()).toBe(migrationChecksum(old));
      const fx = await pool.query(`SELECT rate::text AS rate, audit_id FROM rc_fx_rate`);
      expect(fx.rows).toEqual([{ rate: '10.000000', audit_id: 'rcadm_old_seed' }]);
      const h = await createHarness({
        repos: createPgRepos(pool, { pool, inTx: false }),
        tx: pgTx(pool),
        clock: new ManualClock(T0),
        seedKb: false,
        rc: { client: new FakeResellerProviderClient(0), seedFx: false },
      });
      expect((await rcOf(h).limits.effective()).fx).toMatchObject({ source: 'db', rateMicros: 10_000_000n });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
