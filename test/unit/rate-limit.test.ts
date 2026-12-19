import { describe, expect, it } from 'vitest';
import { ManualClock } from '../../src/domain/clock.js';
import { RateLimiter } from '../../src/domain/rate-limit.js';

describe('RateLimiter', () => {
  it('starts each key with a full and independent bucket', () => {
    const limiter = new RateLimiter(3, new ManualClock());

    expect(limiter.take('alpha')).toBe(true);
    expect(limiter.take('alpha')).toBe(true);
    expect(limiter.take('alpha')).toBe(true);
    expect(limiter.take('alpha')).toBe(false);
    expect(limiter.take('beta')).toBe(true);
  });

  it('retains fractional refills across requests', () => {
    const clock = new ManualClock();
    const limiter = new RateLimiter(2, clock);
    expect(limiter.take('alpha')).toBe(true);
    expect(limiter.take('alpha')).toBe(true);

    clock.advanceMs(15_000);
    expect(limiter.take('alpha')).toBe(false);

    clock.advanceMs(15_000);
    expect(limiter.take('alpha')).toBe(true);
    expect(limiter.take('alpha')).toBe(false);
  });

  it('caps refills at the original capacity', () => {
    const clock = new ManualClock();
    const limiter = new RateLimiter(2, clock);
    expect(limiter.take('alpha')).toBe(true);

    clock.advanceHours(1);
    expect(limiter.take('alpha')).toBe(true);
    expect(limiter.take('alpha')).toBe(true);
    expect(limiter.take('alpha')).toBe(false);
  });

  it('previews availability without consuming tokens', () => {
    const clock = new ManualClock();
    const limiter = new RateLimiter(1, clock);
    expect(limiter.peek('alpha')).toBe(true);
    expect(limiter.size()).toBe(0);
    expect(limiter.take('alpha')).toBe(true);
    expect(limiter.peek('alpha')).toBe(false);

    clock.advanceMs(60_000);
    expect(limiter.peek('alpha')).toBe(true);
    expect(limiter.peek('alpha')).toBe(true);
    expect(limiter.take('alpha')).toBe(true);
    expect(limiter.peek('alpha')).toBe(false);
  });

  it('evicts the least recently used key even after a peek', () => {
    const limiter = new RateLimiter(1, new ManualClock(), 2);
    expect(limiter.take('alpha')).toBe(true);
    expect(limiter.take('beta')).toBe(true);
    expect(limiter.peek('alpha')).toBe(false);

    expect(limiter.take('gamma')).toBe(true);
    expect(limiter.size()).toBe(2);
    expect(limiter.oldestKey()).toBe('beta');
    expect(limiter.peek('beta')).toBe(false);
    expect(limiter.peek('alpha')).toBe(true);
  });

  it('refreshes recency on take even when the bucket is empty', () => {
    const limiter = new RateLimiter(1, new ManualClock(), 2);
    expect(limiter.take('alpha')).toBe(true);
    expect(limiter.take('beta')).toBe(true);
    expect(limiter.take('alpha')).toBe(false);
    expect(limiter.oldestKey()).toBe('beta');

    expect(limiter.take('gamma')).toBe(true);
    expect(limiter.size()).toBe(2);
    expect(limiter.oldestKey()).toBe('alpha');
    expect(limiter.peek('alpha')).toBe(false);
    expect(limiter.peek('beta')).toBe(true);
  });
});
