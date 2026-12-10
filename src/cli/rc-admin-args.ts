import type { SetFxInput, SetLimitsInput } from '../application/rc-limits-service.js';

/**
 * Argument parsing of `pnpm rc:limits` / `pnpm rc:fx` (pure: tested without a database). Values are passed
 * to RcLimitsService unchanged, which validates them exactly like the admin endpoints do.
 */
export class CliUsageError extends Error {}

const BOOLEAN_FLAGS = new Set(['--dry-run', '--force']);

/** `--key value` / `--flag` pairs after the sub-command. Unknown or repeated flags are refused. */
export function parseFlags(args: readonly string[], allowed: readonly string[]): Map<string, string | true> {
  const out = new Map<string, string | true>();
  for (let i = 0; i < args.length; i++) {
    const k = args[i] as string;
    if (!allowed.includes(k)) throw new CliUsageError(`Unknown option: ${k.slice(0, 40)}`);
    if (out.has(k)) throw new CliUsageError(`Repeated option: ${k}`);
    if (BOOLEAN_FLAGS.has(k)) {
      out.set(k, true);
      continue;
    }
    const v = args[i + 1];
    if (v === undefined || v.startsWith('--')) throw new CliUsageError(`Missing value for ${k}`);
    out.set(k, v);
    i++;
  }
  return out;
}

const str = (m: Map<string, string | true>, k: string): string | undefined => {
  const v = m.get(k);
  return typeof v === 'string' ? v : undefined;
};

export const LIMITS_USAGE =
  'pnpm rc:limits get | set [--order USD] [--day USD] --reason "…" --requested-by "…" [--until ISO] [--dry-run] [--request-id ID]';
export const FX_USAGE =
  'pnpm rc:fx get | set --rate 10.00 --source-url https://… --rate-date YYYY-MM-DD --reason "…" --requested-by "…" [--pair USD/BOB] [--force] [--dry-run] [--request-id ID]';

export function limitsSetInput(args: readonly string[]): SetLimitsInput {
  const m = parseFlags(args, [
    '--order',
    '--day',
    '--reason',
    '--requested-by',
    '--until',
    '--dry-run',
    '--request-id',
  ]);
  const order = str(m, '--order');
  const day = str(m, '--day');
  const until = str(m, '--until');
  const requestId = str(m, '--request-id');
  return {
    ...(order !== undefined ? { orderUsd: order } : {}),
    ...(day !== undefined ? { dayUsd: day } : {}),
    ...(until !== undefined ? { effectiveUntil: until } : {}),
    reason: str(m, '--reason') ?? '',
    requestedBy: str(m, '--requested-by') ?? '',
    ...(requestId !== undefined ? { requestId } : {}),
    dryRun: m.get('--dry-run') === true,
    actor: 'cli',
  };
}

export function fxSetInput(args: readonly string[], defaultPair: string): SetFxInput {
  const m = parseFlags(args, [
    '--rate',
    '--source-url',
    '--rate-date',
    '--reason',
    '--requested-by',
    '--pair',
    '--force',
    '--dry-run',
    '--request-id',
  ]);
  const requestId = str(m, '--request-id');
  return {
    currencyPair: str(m, '--pair') ?? defaultPair,
    rate: str(m, '--rate') ?? '',
    sourceUrl: str(m, '--source-url') ?? '',
    rateDate: str(m, '--rate-date') ?? '',
    reason: str(m, '--reason') ?? '',
    requestedBy: str(m, '--requested-by') ?? '',
    ...(requestId !== undefined ? { requestId } : {}),
    dryRun: m.get('--dry-run') === true,
    force: m.get('--force') === true,
    actor: 'cli',
  };
}
