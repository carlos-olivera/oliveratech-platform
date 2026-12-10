import { boliviaParts, BOLIVIA_UTC_OFFSET_MINUTES } from './time.js';

/**
 * Business calendar for wholesaler activations (America/La_Paz, fixed UTC−4, no DST). Separate from
 * `BUSINESS_HOURS` in time.ts, which belongs to the voice channel and is not changed here. Pure: no I/O.
 *
 * Opening hours are given in minutes since local midnight, per weekday (0 = Sunday … 6 = Saturday); a
 * day without an entry is closed. Public holidays are not modelled (open gap, see
 * docs/reseller-provider-balance.md).
 */
export interface OpeningWindow {
  /** Minutes since local midnight, inclusive. */
  start: number;
  /** Minutes since local midnight, exclusive; > start. */
  end: number;
}

export type BusinessCalendar = Readonly<Partial<Record<0 | 1 | 2 | 3 | 4 | 5 | 6, OpeningWindow>>>;

const HHMM_RANGE = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-4]):([0-5]\d)$/;

/** Parses `08:00-18:00` into minutes; throws RangeError on anything else (config validation uses it). */
export function parseOpeningWindow(s: string): OpeningWindow {
  const m = HHMM_RANGE.exec(s.trim());
  if (!m) throw new RangeError('Opening hours must look like HH:MM-HH:MM');
  const start = Number(m[1]) * 60 + Number(m[2]);
  const end = Number(m[3]) * 60 + Number(m[4]);
  if (end > 24 * 60 || end <= start) throw new RangeError('Opening hours must end after they start');
  return { start, end };
}

/** Monday–Friday with one window, Saturday with another, Sunday closed. */
export function weeklyCalendar(weekday: OpeningWindow, saturday: OpeningWindow | null): BusinessCalendar {
  return {
    1: weekday,
    2: weekday,
    3: weekday,
    4: weekday,
    5: weekday,
    ...(saturday ? { 6: saturday } : {}),
  };
}

/** Default: Monday–Friday 08:00–18:00 and Saturday 08:00–16:00 (America/La_Paz). */
export const DEFAULT_BUSINESS_CALENDAR: BusinessCalendar = weeklyCalendar(
  { start: 8 * 60, end: 18 * 60 },
  { start: 8 * 60, end: 16 * 60 },
);

const OFFSET_MS = BOLIVIA_UTC_OFFSET_MINUTES * 60_000;
const MIN_MS = 60_000;
const DAY_MS = 86_400_000;

/** UTC instant of local midnight of the La Paz day containing `at`. */
function localMidnight(at: Date): number {
  const local = at.getTime() + OFFSET_MS;
  return local - (((local % DAY_MS) + DAY_MS) % DAY_MS) - OFFSET_MS;
}

function windowOf(cal: BusinessCalendar, weekday: number): OpeningWindow | undefined {
  return cal[weekday as 0 | 1 | 2 | 3 | 4 | 5 | 6];
}

/** True when `at` falls inside an opening window. */
export function isOpen(at: Date, cal: BusinessCalendar = DEFAULT_BUSINESS_CALENDAR): boolean {
  const p = boliviaParts(at);
  const w = windowOf(cal, p.weekday);
  if (!w) return false;
  const minute = p.hour * 60 + p.minute + at.getUTCSeconds() / 60 + at.getUTCMilliseconds() / 60_000;
  return minute >= w.start && minute < w.end;
}

/**
 * `at` itself when the business is open, otherwise the start of the next opening window. Throws when the
 * calendar has no opening at all (misconfiguration).
 */
export function nextOpening(at: Date, cal: BusinessCalendar = DEFAULT_BUSINESS_CALENDAR): Date {
  if (isOpen(at, cal)) return new Date(at);
  const midnight = localMidnight(at);
  for (let d = 0; d <= 7; d++) {
    const dayStart = midnight + d * DAY_MS;
    const w = windowOf(cal, boliviaParts(new Date(dayStart)).weekday);
    if (!w) continue;
    const open = dayStart + w.start * MIN_MS;
    if (open >= at.getTime()) return new Date(open);
  }
  throw new RangeError('Business calendar has no opening hours');
}

/**
 * Adds `hours` of open time to `from` (time outside opening windows does not count). Examples with the
 * default calendar: Saturday 15:30 + 2 h → Monday 09:30; Sunday 11:00 + 2 h → Monday 10:00.
 */
export function addBusinessHours(
  from: Date,
  hours: number,
  cal: BusinessCalendar = DEFAULT_BUSINESS_CALENDAR,
): Date {
  if (!Number.isFinite(hours) || hours < 0) throw new RangeError('hours must be a non-negative number');
  let remaining = Math.round(hours * 60 * MIN_MS);
  let cursor = nextOpening(from, cal);
  for (let guard = 0; guard < 400; guard++) {
    const w = windowOf(cal, boliviaParts(cursor).weekday) as OpeningWindow;
    const closeAt = localMidnight(cursor) + w.end * MIN_MS;
    const available = closeAt - cursor.getTime();
    if (remaining <= available) return new Date(cursor.getTime() + remaining);
    remaining -= available;
    cursor = nextOpening(new Date(closeAt), cal);
  }
  throw new RangeError('hours too large for the business calendar');
}
