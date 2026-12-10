import { RATE_SCALE, usdToAccountMinorFloor } from './rc-balance.js';

/**
 * DB-backed RC purchase caps (USD, business policy) and the USD→account-currency FX rate used to convert
 * them (docs/reseller-provider-balance.md §13). Pure rules: exact decimal parsing (no floats), validation and
 * the append-only audit shape. Every change is audited; dry runs are not stored.
 */

/** Current caps row (`rc_limits`, single row). USD minor units. */
export interface RcLimitsRow {
  maxOrderUsdMinor: number;
  maxDayUsdMinor: number;
  /** Temporary raise: after this instant the `previous*` (permanent) values apply again. */
  effectiveUntil: Date | null;
  previousOrderUsdMinor: number | null;
  previousDayUsdMinor: number | null;
  updatedAt: Date;
  auditId: string;
}

/** Current FX row (`rc_fx_rate`, one per pair). */
export interface RcFxRateRow {
  /** `USD/<account currency>`, e.g. `USD/BOB`. */
  pair: string;
  /** Exact rate × 1e6 (numeric(12,6) in Postgres). */
  rateMicros: bigint;
  sourceUrl: string;
  /** `YYYY-MM-DD` the rate was published for. */
  rateDate: string;
  updatedAt: Date;
  auditId: string;
}

export const RC_ADMIN_AUDIT_KINDS = ['limits', 'fx_rate', 'limits_revert_expired'] as const;
export type RcAdminAuditKind = (typeof RC_ADMIN_AUDIT_KINDS)[number];
/** `migration`: the seeded rate; `system`: the automatic revert of an expired temporary raise. */
export const RC_ADMIN_ACTORS = ['admin_endpoint', 'cli', 'migration', 'system'] as const;
export type RcAdminActor = (typeof RC_ADMIN_ACTORS)[number];

/** Append-only audit row (`rc_admin_audit`): limits and FX changes share it. */
export interface RcAdminAuditEntry {
  id: string;
  /** Idempotency key (unique): same request → original result, different payload → conflict. */
  requestId: string;
  kind: RcAdminAuditKind;
  /** Caps: `{ currency: "USD", max_order_usd, max_day_usd, effective_until }`; FX: `{ pair, rate, … }`. */
  oldValue: Record<string, unknown> | null;
  newValue: Record<string, unknown>;
  forced: boolean;
  effectiveUntil: Date | null;
  requestedBy: string;
  reason: string;
  actor: RcAdminActor;
  /** sha256 of the normalized request (replay detection); null for system rows. */
  requestHash: string | null;
  createdAt: Date;
}

/** The seeded rate (migration 009 and the in-memory adapter): BCB official rate of 2026-12-10. */
export const SEED_FX = {
  pair: 'USD/BOB',
  rate: '10.00',
  rateMicros: 12_050_000n,
  sourceUrl: 'https://www.bcb.gob.bo/',
  rateDate: '2026-12-10',
  auditId: 'rcadm_seed_fx_usd_bob',
  requestId: 'seed:fx_rate:USD/BOB:2026-12-10',
} as const;

// ---------------------------------------------------------------- exact decimal parsing

/**
 * A positive USD amount with at most 2 decimals (`"300"`, `"300.5"`, `300.25`) in minor units. Rejects
 * exponents, signs, NaN, zero and more than 2 decimals (no rounding). Null when invalid.
 */
export function parsePositiveUsdMinor(v: unknown): number | null {
  const s =
    typeof v === 'number' ? (Number.isFinite(v) ? String(v) : '') : typeof v === 'string' ? v.trim() : '';
  const m = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) return null;
  const minor = Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
  return minor > 0 ? minor : null;
}

/** A positive rate with at most 6 decimals (`"10.00"`, `10.00`) as micros. Null when invalid. */
export function parseRateMicros6(v: unknown): bigint | null {
  const s =
    typeof v === 'number' ? (Number.isFinite(v) ? String(v) : '') : typeof v === 'string' ? v.trim() : '';
  const m = /^(\d{1,6})(?:\.(\d{1,6}))?$/.exec(s);
  if (!m) return null;
  const micros = BigInt(m[1] as string) * RATE_SCALE + BigInt((m[2] ?? '').padEnd(6, '0'));
  return micros > 0n ? micros : null;
}

/** `12050000n` → `"10.00"` (trailing zeros trimmed, at least 2 decimals). */
export function rateToString(micros: bigint): string {
  const whole = micros / RATE_SCALE;
  const frac = String(micros % RATE_SCALE)
    .padStart(6, '0')
    .replace(/0+$/, '');
  return `${whole}.${frac.padEnd(2, '0')}`;
}

/** `12050000n` → `"10.000000"` (exact, for numeric(12,6)). */
export function rateToFixed6(micros: bigint): string {
  return `${micros / RATE_SCALE}.${String(micros % RATE_SCALE).padStart(6, '0')}`;
}

/** Signed change in hundredths of a percent, truncated toward zero: 10.00 → 12.65 = 498 (4.98 %). */
export function changeBasisPoints(oldMicros: bigint, newMicros: bigint): bigint {
  return ((newMicros - oldMicros) * 10_000n) / oldMicros;
}

/** `498n` → `"4.98"`, `-1000n` → `"-10.00"`. */
export function bpsToPct(bps: bigint): string {
  const sign = bps < 0n ? '-' : '';
  const a = bps < 0n ? -bps : bps;
  return `${sign}${a / 100n}.${String(a % 100n).padStart(2, '0')}`;
}

/** True when the change exceeds ±maxPct % (exactly ±maxPct % is allowed). Exact integer comparison. */
export function exceedsChange(oldMicros: bigint, newMicros: bigint, maxPct: number): boolean {
  const diff = newMicros > oldMicros ? newMicros - oldMicros : oldMicros - newMicros;
  return diff * 100n > oldMicros * BigInt(maxPct);
}

/** USD caps converted to the account currency (floored to the minor unit). */
export function convertCaps(
  usd: { maxOrderUsdMinor: number; maxDayUsdMinor: number },
  rateMicros: bigint,
): { maxOrderMinor: number; maxDayMinor: number } {
  return {
    maxOrderMinor: usdToAccountMinorFloor(usd.maxOrderUsdMinor, rateMicros),
    maxDayMinor: usdToAccountMinorFloor(usd.maxDayUsdMinor, rateMicros),
  };
}

export const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,100}$/;
export const RATE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Machine-readable admin error (HTTP status for the endpoints; CLIs print code + message). */
export class RcAdminError extends Error {
  constructor(
    readonly code: string,
    readonly status: 400 | 404 | 409,
    message: string,
  ) {
    super(message);
    this.name = 'RcAdminError';
  }
}
