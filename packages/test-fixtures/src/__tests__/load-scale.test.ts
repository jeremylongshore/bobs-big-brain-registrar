import { describe, expect, it } from 'vitest';
import { availableParallelism, loadavg } from 'node:os';
import { loadScale, scaled } from '../load-scale.js';

describe('loadScale', () => {
  it('honours TEST_TIME_SCALE, floored and capped at 10', () => {
    expect(loadScale({ TEST_TIME_SCALE: '3' })).toBe(3);
    expect(loadScale({ TEST_TIME_SCALE: '2.9' })).toBe(2);
    expect(loadScale({ TEST_TIME_SCALE: '40' })).toBe(10);
    expect(scaled(5_000, { TEST_TIME_SCALE: '4' })).toBe(20_000);
  });

  it('ignores a TEST_TIME_SCALE below 1 or not a number', () => {
    const auto = loadScale({});
    expect(loadScale({ TEST_TIME_SCALE: '0' })).toBe(auto);
    expect(loadScale({ TEST_TIME_SCALE: 'fast' })).toBe(auto);
  });

  it('follows the load per CPU plus one half, between 1 and 6', () => {
    const expected = Math.min(
      6,
      Math.max(1, Math.ceil(loadavg()[0]! / availableParallelism() + 0.5)),
    );
    const got = loadScale({});
    // The load can move between the two reads by one step at most.
    expect(Math.abs(got - expected)).toBeLessThanOrEqual(1);
    expect(got).toBeGreaterThanOrEqual(1);
    expect(got).toBeLessThanOrEqual(6);
  });
});
