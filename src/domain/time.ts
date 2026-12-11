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

/** `2026-12-11T14:33:13Z` → `11/12/2026 10:33` (DD/MM/AAAA HH:mm, America/La_Paz). */
export function formatBoliviaNumericDateTime(at: Date): string {
  const t = at.getTime();
  if (!Number.isFinite(t)) throw new RangeError('Invalid date');
  const local = new Date(t + BOLIVIA_UTC_OFFSET_MINUTES * 60_000);
  const p2 = (n: number) => String(n).padStart(2, '0');
  return (
    `${p2(local.getUTCDate())}/${p2(local.getUTCMonth() + 1)}/${local.getUTCFullYear()} ` +
    `${p2(local.getUTCHours())}:${p2(local.getUTCMinutes())}`
  );
}

// ---------------------------------------------------------------- America/La_Paz calendar helpers
// Same fixed offset as above: calendar days and months "in Bolivia" are UTC shifted by −4 h.

const OFFSET_MS = BOLIVIA_UTC_OFFSET_MINUTES * 60_000;
const DAY_MS = 86_400_000;

/** Wall-clock fields in America/La_Paz. `weekday`: 0 = Sunday … 6 = Saturday. */
export function boliviaParts(at: Date) {
  const local = new Date(at.getTime() + OFFSET_MS);
  return {
    year: local.getUTCFullYear(),
    month: local.getUTCMonth() + 1,
    day: local.getUTCDate(),
    weekday: local.getUTCDay(),
    hour: local.getUTCHours(),
    minute: local.getUTCMinutes(),
  };
}

/** Calendar day in La Paz, `YYYY-MM-DD`. */
export function boliviaDay(at: Date): string {
  return new Date(at.getTime() + OFFSET_MS).toISOString().slice(0, 10);
}

/** Calendar month in La Paz, `YYYY-MM`. */
export function boliviaMonth(at: Date): string {
  return boliviaDay(at).slice(0, 7);
}

/** UTC instant at which the La Paz day `YYYY-MM-DD` starts. */
export function boliviaDayStart(day: string): Date {
  const t = Date.parse(`${day}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(t)) throw new RangeError('Invalid day');
  return new Date(t - OFFSET_MS);
}

/** [from, to) in UTC covering the La Paz day `YYYY-MM-DD`. */
export function boliviaDayRange(day: string): { from: Date; to: Date } {
  const from = boliviaDayStart(day);
  return { from, to: new Date(from.getTime() + DAY_MS) };
}

/** [from, to) in UTC covering the La Paz calendar month `YYYY-MM`. */
export function boliviaMonthRange(month: string): { from: Date; to: Date } {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  const mm = m ? Number(m[2]) : 0;
  if (!m || mm < 1 || mm > 12) throw new RangeError('Invalid month');
  const y = Number(m[1]);
  return {
    from: new Date(Date.UTC(y, mm - 1, 1) - OFFSET_MS),
    to: new Date(Date.UTC(y, mm, 1) - OFFSET_MS),
  };
}

/** The La Paz day `n` days after (negative: before) `day`. */
export function addBoliviaDays(day: string, n: number): string {
  return boliviaDay(new Date(boliviaDayStart(day).getTime() + n * DAY_MS));
}

export const BUSINESS_HOURS = { startHour: 9, endHour: 18 } as const;

/** Business hours: Monday–Friday, [startHour, endHour) La Paz time. Default 09:00–18:00. */
export function isBoliviaBusinessHours(
  at: Date,
  hours: { startHour: number; endHour: number } = BUSINESS_HOURS,
) {
  const p = boliviaParts(at);
  return p.weekday >= 1 && p.weekday <= 5 && p.hour >= hours.startHour && p.hour < hours.endHour;
}
