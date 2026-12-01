import { createHash } from 'node:crypto';
import type { LedgerEntryInput } from './model.js';

export const GENESIS_HASH = '0'.repeat(64);

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
}

/**
 * Tamper-evidence hash chain: each entry hashes the previous entry's hash plus its own canonical
 * content. Combined with the DB trigger that forbids UPDATE/DELETE, edits become detectable.
 */
export function ledgerEntryHash(prevHash: string, seq: number, at: Date, e: LedgerEntryInput): string {
  return createHash('sha256')
    .update(
      canonical({
        prevHash,
        seq,
        at: at.toISOString(),
        kind: e.kind,
        orderId: e.orderId,
        amountMinor: e.amountMinor,
        currency: e.currency,
        refs: e.refs,
        reversesEntryId: e.reversesEntryId,
        memo: e.memo,
        createdBy: e.createdBy,
      }),
    )
    .digest('hex');
}
