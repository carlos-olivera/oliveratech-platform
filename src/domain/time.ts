/**
 * Customer-facing date formatting. America/La_Paz is a fixed UTC−4 offset (no DST since 1932), so
 * the wall time is derived arithmetically: no Intl/ICU data, identical output on every runtime.
 * Display only — stored dates stay ISO / timestamptz.
 */
export const BOLIVIA_UTC_OFFSET_MINUTES = -4 * 60;

const MONTHS_ES = [
  'ene',
  'feb',
  'mar',
  'abr',
  'may',
  'jun',
  'jul',
  'ago',
  'sep',
  'oct',
  'nov',
  'dic',
] as const;

/** `2026-12-08T03:52:10Z` → `7 dic 2026, 23:52 (hora de Bolivia)`. Seconds are omitted. */
export function formatBoliviaDateTime(at: Date): string {
  const t = at.getTime();
  if (!Number.isFinite(t)) throw new RangeError('Invalid date');
  const local = new Date(t + BOLIVIA_UTC_OFFSET_MINUTES * 60_000);
  const day = local.getUTCDate();
  const month = MONTHS_ES[local.getUTCMonth()];
  const year = local.getUTCFullYear();
  const hh = String(local.getUTCHours()).padStart(2, '0');
  const mm = String(local.getUTCMinutes()).padStart(2, '0');
  return `${day} ${month} ${year}, ${hh}:${mm} (hora de Bolivia)`;
}
