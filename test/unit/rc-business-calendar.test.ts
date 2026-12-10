import { describe, expect, it } from 'vitest';
import {
  addBusinessHours,
  DEFAULT_BUSINESS_CALENDAR,
  isOpen,
  nextOpening,
  parseOpeningWindow,
  weeklyCalendar,
} from '../../src/domain/business-calendar.js';
import { BUSINESS_HOURS } from '../../src/domain/time.js';

/** La Paz wall time (UTC−4) → UTC instant. March 2026: Fri 13, Sat 14, Sun 15, Mon 16. */
const lp = (local: string) => new Date(`${local}:00.000-04:00`);

describe('business calendar (America/La_Paz, wholesaler activations)', () => {
  it('defaults: Mon–Fri 08:00–18:00, Sat 08:00–16:00, Sunday closed', () => {
    expect(isOpen(lp('2026-03-16T08:00'))).toBe(true);
    expect(isOpen(lp('2026-03-16T07:59'))).toBe(false);
    expect(isOpen(lp('2026-03-16T17:59'))).toBe(true);
    expect(isOpen(lp('2026-03-16T18:00'))).toBe(false);
    expect(isOpen(lp('2026-03-14T15:59'))).toBe(true);
    expect(isOpen(lp('2026-03-14T16:00'))).toBe(false);
    expect(isOpen(lp('2026-03-15T11:00'))).toBe(false);
  });

  it('Saturday 15:30 + 2 business hours → Monday 09:30', () => {
    expect(addBusinessHours(lp('2026-03-14T15:30'), 2)).toEqual(lp('2026-03-16T09:30'));
  });

  it('Sunday + 2 h → Monday 10:00 (counts from the Monday opening)', () => {
    expect(addBusinessHours(lp('2026-03-15T11:00'), 2)).toEqual(lp('2026-03-16T10:00'));
  });

  it('late Friday: 17:00 + 2 h → Saturday 09:00; 19:00 + 2 h → Saturday 10:00', () => {
    expect(addBusinessHours(lp('2026-03-13T17:00'), 2)).toEqual(lp('2026-03-14T09:00'));
    expect(addBusinessHours(lp('2026-03-13T19:00'), 2)).toEqual(lp('2026-03-14T10:00'));
  });

  it('Friday 23:30 La Paz (already Saturday in UTC) opens Saturday 08:00 La Paz', () => {
    const at = lp('2026-03-13T23:30');
    expect(at.toISOString()).toBe('2026-03-14T03:30:00.000Z');
    expect(nextOpening(at)).toEqual(lp('2026-03-14T08:00'));
  });

  it('inside a window it is just +2 h; before opening it counts from the opening', () => {
    expect(addBusinessHours(lp('2026-03-10T10:15'), 2)).toEqual(lp('2026-03-10T12:15'));
    expect(addBusinessHours(lp('2026-03-10T06:00'), 2)).toEqual(lp('2026-03-10T10:00'));
    expect(addBusinessHours(lp('2026-03-10T17:00'), 2)).toEqual(lp('2026-03-11T09:00'));
    expect(nextOpening(lp('2026-03-10T10:15'))).toEqual(lp('2026-03-10T10:15'));
  });

  it('configurable: Saturday closed → Saturday 15:30 + 2 h = Monday 10:00', () => {
    const cal = weeklyCalendar(parseOpeningWindow('08:00-18:00'), null);
    expect(isOpen(lp('2026-03-14T10:00'), cal)).toBe(false);
    expect(addBusinessHours(lp('2026-03-14T15:30'), 2, cal)).toEqual(lp('2026-03-16T10:00'));
  });

  it('parses HH:MM-HH:MM and rejects anything else', () => {
    expect(parseOpeningWindow('08:30-16:00')).toEqual({ start: 510, end: 960 });
    for (const bad of ['8-16', '18:00-08:00', '08:00-08:00', '25:00-26:00', '']) {
      expect(() => parseOpeningWindow(bad)).toThrow(RangeError);
    }
    expect(() => nextOpening(new Date(), {})).toThrow(RangeError);
    expect(() => addBusinessHours(new Date(), -1)).toThrow(RangeError);
  });

  it('does not change the voice-channel business hours', () => {
    expect(BUSINESS_HOURS).toEqual({ startHour: 9, endHour: 18 });
    expect(DEFAULT_BUSINESS_CALENDAR[0]).toBeUndefined();
  });
});
