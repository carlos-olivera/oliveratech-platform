import { randomUUID } from 'node:crypto';

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

/** Test clock that can be moved forward deterministically. */
export class ManualClock implements Clock {
  private current: Date;
  constructor(start: Date | string = '2026-01-15T12:00:00.000Z') {
    this.current = new Date(start);
  }
  now(): Date {
    return new Date(this.current);
  }
  set(d: Date | string): void {
    this.current = new Date(d);
  }
  advanceMs(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }
  advanceHours(h: number): void {
    this.advanceMs(h * 3_600_000);
  }
}

export interface IdGenerator {
  /** Returns a new id with a short human-readable prefix, e.g. `ord_…`. */
  next(prefix: string): string;
}

export const uuidIds: IdGenerator = { next: (prefix) => `${prefix}_${randomUUID()}` };

export class SequentialIds implements IdGenerator {
  private n = 0;
  next(prefix: string): string {
    this.n += 1;
    return `${prefix}_${String(this.n).padStart(6, '0')}`;
  }
}
