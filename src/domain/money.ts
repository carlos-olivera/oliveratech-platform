import { DomainError } from './errors.js';

/**
 * Money is always an integer amount of minor units (e.g. cents / centavos) plus an ISO-4217 code.
 * Floats are never used for amounts. FX rates are fixed-point integers scaled by 1e6 ("micros"),
 * buffers are basis points (1 bps = 0.01 %).
 */
export interface Money {
  readonly amountMinor: number;
  readonly currency: string;
}

export const FX_RATE_SCALE = 1_000_000n;
export const BPS_SCALE = 10_000n;

const CURRENCY_RE = /^[A-Z]{3}$/;

export function assertCurrency(code: string): string {
  if (!CURRENCY_RE.test(code)) throw new DomainError('invalid_input', `Invalid currency code: ${code}`);
  return code;
}

export function assertMinor(amountMinor: number): number {
  if (!Number.isSafeInteger(amountMinor)) {
    throw new DomainError('invalid_input', 'Money amounts must be safe integers in minor units');
  }
  return amountMinor;
}

export function money(amountMinor: number, currency: string): Money {
  return { amountMinor: assertMinor(amountMinor), currency: assertCurrency(currency) };
}

/** Parses a decimal string such as "6.9600" into a fixed-point integer scaled by 1e6. */
export function parseRateMicros(rate: string): bigint {
  const m = /^(\d{1,9})(?:\.(\d{1,6}))?$/.exec(rate.trim());
  if (!m) throw new DomainError('invalid_input', `Invalid FX rate: ${rate}`);
  const whole = BigInt(m[1] ?? '0');
  const frac = BigInt((m[2] ?? '').padEnd(6, '0'));
  const micros = whole * FX_RATE_SCALE + frac;
  if (micros <= 0n) throw new DomainError('invalid_input', 'FX rate must be positive');
  return micros;
}

/** Integer division rounding up (amounts charged are never rounded down against the business). */
export function ceilDiv(a: bigint, b: bigint): bigint {
  if (b <= 0n) throw new Error('ceilDiv divisor must be positive');
  return a >= 0n ? (a + b - 1n) / b : a / b;
}

/**
 * Converts `amountMinor` (in the source currency) to the target currency applying an FX rate in micros
 * and a buffer in basis points. Assumes both currencies use 2 decimal places (true for BOB/USD/EUR).
 */
export function convertMinor(amountMinor: bigint, rateMicros: bigint, bufferBps: bigint): bigint {
  if (bufferBps < 0n) throw new DomainError('invalid_input', 'FX buffer cannot be negative');
  return ceilDiv(amountMinor * rateMicros * (BPS_SCALE + bufferBps), FX_RATE_SCALE * BPS_SCALE);
}

export function toSafeNumber(v: bigint): number {
  if (v > BigInt(Number.MAX_SAFE_INTEGER) || v < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new DomainError('invalid_input', 'Amount exceeds safe integer range');
  }
  return Number(v);
}

/**
 * Exact conversion of integer minor units to a 2-decimal string: 12345 → "123.45", 5 → "0.05".
 * No floating-point arithmetic is involved.
 */
export function minorToDecimalString(amountMinor: number): string {
  assertMinor(amountMinor);
  const sign = amountMinor < 0 ? '-' : '';
  const abs = Math.abs(amountMinor);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/**
 * Exact parse of a decimal amount (string or JSON number with ≤ 2 decimals) into minor units.
 * Numbers are converted through their shortest round-trip string representation, which is exact
 * for values with ≤ 2 decimals well below 2^53 / 100. More than 2 decimals → error (fail closed).
 */
export function decimalToMinor(value: string | number): number {
  const s = typeof value === 'number' ? (Number.isFinite(value) ? String(value) : '') : value.trim();
  const m = /^(-?)(\d{1,13})(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) throw new DomainError('invalid_input', `Not a 2-decimal amount: ${s}`);
  const minor = Number(m[2]) * 100 + Number((m[3] ?? '').padEnd(2, '0'));
  return m[1] === '-' ? -minor : minor;
}

/** Human display only (e.g. "Bs 123.45"). Never parse this back into an amount. */
export function formatMoney(m: Money): string {
  const sign = m.amountMinor < 0 ? '-' : '';
  const abs = Math.abs(m.amountMinor);
  const whole = Math.floor(abs / 100);
  const cents = String(abs % 100).padStart(2, '0');
  const symbol = m.currency === 'BOB' ? 'Bs' : m.currency;
  return `${sign}${symbol} ${whole}.${cents}`;
}
