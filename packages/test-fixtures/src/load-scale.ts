import { availableParallelism, loadavg } from 'node:os';

/**
 * How much slower than an idle machine this one is right now, as a whole number
 * from 1 to 6. A test's time limit bounds how long it may take to finish; it is
 * not what the test checks. On a machine shared by several sessions the same
 * test can take several times longer, and a fixed 5-second limit then fails a
 * correct test, which teaches people to skip the pre-push hook.
 *
 * The factor is the one-minute load average per CPU plus one half, rounded up,
 * at least 1 and at most 6: below half a busy CPU per core the limits are
 * unchanged, a saturated machine doubles them, twice saturated triples them.
 * (Plain rounding up left a machine at 95% load unscaled, and a test failed
 * there.) TEST_TIME_SCALE (1-10) overrides it.
 */
// The root vitest.config.ts repeats this formula inline (configuration may not
// import this package). Change both together.
export function loadScale(env: NodeJS.ProcessEnv = process.env): number {
  const forced = Number(env['TEST_TIME_SCALE']);
  if (Number.isFinite(forced) && forced >= 1) return Math.min(10, Math.floor(forced));
  const perCpu = loadavg()[0]! / Math.max(1, availableParallelism());
  return Math.min(6, Math.max(1, Math.ceil(perCpu + 0.5)));
}

/** `ms` scaled by {@link loadScale}. */
export function scaled(ms: number, env: NodeJS.ProcessEnv = process.env): number {
  return ms * loadScale(env);
}
