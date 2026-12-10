/**
 * Business hours of the invoicing provider and the SLA deadline counted only in open minutes
 * (INVOICE_PROVIDER_BUSINESS_HOURS / _TIMEZONE / _HOLIDAYS). Pure: wall times are resolved with Intl for
 * the configured IANA zone (America/La_Paz has no DST, but nothing here assumes it).
 */

/** Open window per weekday (0 = Sunday … 6 = Saturday) in minutes after local midnight; null = closed. */
export type WeeklyHours = ReadonlyArray<readonly [number, number] | null>;

export interface BusinessSchedule {
  timeZone: string;
  week: WeeklyHours;
  /** Local `YYYY-MM-DD` days closed all day. */
  holidays: ReadonlySet<string>;
}

export class BusinessHoursError extends Error {}

const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;

function dayIndex(name: string): number {
  const i = DAY_NAMES.indexOf(name as (typeof DAY_NAMES)[number]);
  if (i < 0) throw new BusinessHoursError(`unknown day "${name}" (use mon, tue, wed, thu, fri, sat, sun)`);
  return i;
}

function minutesOf(hh: string, mm: string): number {
  const h = Number(hh);
  const m = Number(mm);
  if (h > 24 || m > 59 || (h === 24 && m !== 0)) throw new BusinessHoursError(`invalid time ${hh}:${mm}`);
  return h * 60 + m;
}

/**
 * Strict parser: `mon-fri 08:00-18:00; sat 08:00-16:00`. Segments separated by `;`, each a day list
 * (`mon`, `mon-fri`, `mon,wed,fri-sat`; ranges go forward from Monday to Sunday) and one `HH:MM-HH:MM`
 * window (open < close, `24:00` allowed as a close). Days not listed are closed; a day listed twice is
 * an error.
 */
export function parseBusinessHours(spec: string): WeeklyHours {
  const week: Array<[number, number] | null> = [null, null, null, null, null, null, null];
  const segments = spec
    .split(';')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
  if (segments.length === 0) throw new BusinessHoursError('no opening hours given');
  for (const seg of segments) {
    const m = /^([a-z,-]+)\s+(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(seg);
    if (!m) throw new BusinessHoursError(`cannot parse "${seg}" (expected e.g. "mon-fri 08:00-18:00")`);
    const open = minutesOf(m[2] as string, m[3] as string);
    const close = minutesOf(m[4] as string, m[5] as string);
    if (open >= close) throw new BusinessHoursError(`opening must be before closing in "${seg}"`);
    const days: number[] = [];
    for (const part of (m[1] as string).split(',')) {
      const range = /^([a-z]{3})(?:-([a-z]{3}))?$/.exec(part);
      if (!range) throw new BusinessHoursError(`invalid day list "${m[1]}"`);
      // Monday-first order so that "mon-sun" works and "fri-mon" is rejected.
      const order = (d: number) => (d + 6) % 7;
      const from = dayIndex(range[1] as string);
      const to = range[2] ? dayIndex(range[2]) : from;
      if (order(to) < order(from)) throw new BusinessHoursError(`day range "${part}" goes backwards`);
      for (let k = order(from); k <= order(to); k++) days.push((k + 1) % 7);
    }
    for (const d of days) {
      if (week[d]) throw new BusinessHoursError(`${DAY_NAMES[d]} is listed twice`);
      week[d] = [open, close];
    }
  }
  return week;
}

/** Comma list of `YYYY-MM-DD` (real calendar days). */
export function parseHolidays(csv: string | null | undefined): Set<string> {
  const out = new Set<string>();
  for (const raw of (csv ?? '').split(',')) {
    const d = raw.trim();
    if (!d) continue;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d);
    const ok =
      m !== null &&
      new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).toISOString().slice(0, 10) === d;
    if (!ok) throw new BusinessHoursError(`invalid holiday "${d}" (expected YYYY-MM-DD)`);
    out.add(d);
  }
  return out;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

export function assertTimeZone(timeZone: string): void {
  try {
    formatter(timeZone);
  } catch {
    throw new BusinessHoursError('unknown time zone');
  }
}

interface LocalParts {
  y: number;
  mo: number;
  d: number;
  h: number;
  mi: number;
  s: number;
}

function localParts(t: number, timeZone: string): LocalParts {
  const p: Record<string, number> = {};
  for (const x of formatter(timeZone).formatToParts(new Date(t)))
    if (x.type !== 'literal') p[x.type] = Number(x.value);
  return { y: p.year!, mo: p.month!, d: p.day!, h: p.hour! % 24, mi: p.minute!, s: p.second! };
}

const offsetAt = (t: number, tz: string) => {
  const p = localParts(t, tz);
  return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(t / 1000) * 1000;
};

/** UTC instant of local wall time `minutes` after midnight of y-mo-d (minutes may be 1440). */
function zonedInstant(y: number, mo: number, d: number, minutes: number, tz: string): number {
  const guess = Date.UTC(y, mo - 1, d, 0, minutes);
  const first = guess - offsetAt(guess, tz);
  const second = guess - offsetAt(first, tz);
  return second;
}

const pad = (n: number) => String(n).padStart(2, '0');

/**
 * The instant at which `minutes` of open business time have elapsed after `sentAt`. Time outside the
 * windows (nights, closed days, holidays) does not count: a request sent outside hours starts its clock
 * at the next opening. A deadline can fall exactly on a closing time.
 */
export function businessDeadline(sentAt: Date, s: BusinessSchedule, minutes: number): Date {
  if (!Number.isFinite(minutes) || minutes <= 0) throw new RangeError('minutes must be positive');
  let remaining = Math.round(minutes * 60_000);
  let cursor = sentAt.getTime();
  // Bounded walk: a schedule with one open minute a week still ends long before this.
  for (let i = 0; i < 3700; i++) {
    const p = localParts(cursor, s.timeZone);
    const day = `${p.y}-${pad(p.mo)}-${pad(p.d)}`;
    const weekday = new Date(Date.UTC(p.y, p.mo - 1, p.d)).getUTCDay();
    const window = s.holidays.has(day) ? null : s.week[weekday];
    if (window) {
      const open = zonedInstant(p.y, p.mo, p.d, window[0], s.timeZone);
      const close = zonedInstant(p.y, p.mo, p.d, window[1], s.timeZone);
      const start = Math.max(cursor, open);
      if (start < close) {
        if (remaining <= close - start) return new Date(start + remaining);
        remaining -= close - start;
      }
    }
    const next = new Date(Date.UTC(p.y, p.mo - 1, p.d + 1));
    cursor = zonedInstant(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 0, s.timeZone);
  }
  throw new BusinessHoursError('no business hours in the next ten years');
}
