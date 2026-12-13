import type { IndexRefresher, RefreshOutcome } from './index-refresher.js';

/**
 * Promotions made outside this API process (the `brain-admin` CLI, the plugin's
 * `govern` command on a timer, the nightly compile) never call the API's
 * post-promotion refresh, so on a server where nothing else re-indexes, those
 * memories stay unsearchable. This opt-in timer closes that gap: on each tick it
 * reads the tenant's measured staleness and runs the SAME export→reindex chain
 * the promote route runs, only when the index is behind.
 *
 * Off unless TEAMKB_INDEX_REFRESH_INTERVAL_SECONDS is set. A host that already
 * re-indexes on its own schedule (for example a nightly compile with its own
 * reindex gate) should leave it off rather than run two writers against one
 * index; the container image turns it on because nothing else runs there.
 */

/** Smallest and largest accepted interval, in seconds. */
export const MIN_REFRESH_INTERVAL_SECONDS = 10;
export const MAX_REFRESH_INTERVAL_SECONDS = 86_400;

/**
 * Parse TEAMKB_INDEX_REFRESH_INTERVAL_SECONDS. Unset, empty or "0" means off
 * (null). Anything else must be a whole number of seconds in range; an invalid
 * value throws so the server refuses to start instead of guessing.
 */
export function parseRefreshIntervalSeconds(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const value = raw.trim();
  if (value === '' || value === '0') return null;
  if (!/^\d+$/.test(value)) {
    throw new Error(
      `TEAMKB_INDEX_REFRESH_INTERVAL_SECONDS must be a whole number of seconds, got "${raw}"`,
    );
  }
  const seconds = Number(value);
  if (seconds < MIN_REFRESH_INTERVAL_SECONDS || seconds > MAX_REFRESH_INTERVAL_SECONDS) {
    throw new Error(
      `TEAMKB_INDEX_REFRESH_INTERVAL_SECONDS must be 0 (off) or between ` +
        `${MIN_REFRESH_INTERVAL_SECONDS} and ${MAX_REFRESH_INTERVAL_SECONDS}, got ${seconds}`,
    );
  }
  return seconds;
}

/**
 * Run refreshes one at a time. The promote route, the hold-release route, the
 * source-governance route and the timer all share one refresher; without this
 * two of them could re-index the same tenant index concurrently.
 */
export function serializeRefresher(inner: IndexRefresher): IndexRefresher {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    refreshAfterPromotion(tenantId: string): Promise<RefreshOutcome> {
      const run = tail.then(() => inner.refreshAfterPromotion(tenantId));
      tail = run.catch(() => undefined);
      return run;
    },
  };
}

export interface StaleIndexRefreshOptions {
  refresher: IndexRefresher;
  tenantId: string;
  /** Seconds the index is behind: null = never measured, 0 = fresh. */
  staleness: () => number | null;
  intervalSeconds: number;
  log?: (msg: string) => void;
}

/** What one tick did. */
export type TickResult =
  { action: 'fresh' } | { action: 'busy' } | { action: 'refreshed'; outcome: RefreshOutcome };

export interface StaleIndexRefresh {
  /** Run one check now (the timer calls this; tests call it directly). */
  tick(): Promise<TickResult>;
  stop(): void;
}

export function startStaleIndexRefresh(opts: StaleIndexRefreshOptions): StaleIndexRefresh {
  const log = opts.log ?? ((msg: string): void => void process.stderr.write(`${msg}\n`));
  let inFlight = false;

  async function tick(): Promise<TickResult> {
    if (inFlight) return { action: 'busy' };
    inFlight = true;
    try {
      // Never measured (null) also refreshes: a new or restored server builds
      // its first index without waiting for a promotion.
      if (opts.staleness() === 0) return { action: 'fresh' };
      const outcome = await opts.refresher.refreshAfterPromotion(opts.tenantId);
      if (!outcome.ok) {
        log(
          `[teamkb-api] stale-index refresh did not complete (tenant=${opts.tenantId}): ` +
            `${outcome.error ?? outcome.skipped ?? 'unknown'}; will retry next interval`,
        );
      }
      return { action: 'refreshed', outcome };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log(`[teamkb-api] stale-index refresh failed (tenant=${opts.tenantId}): ${msg}`);
      return { action: 'refreshed', outcome: { ok: false, error: msg } };
    } finally {
      inFlight = false;
    }
  }

  const timer = setInterval(() => void tick(), opts.intervalSeconds * 1000);
  timer.unref();
  // First check right away, so a new or restored server does not wait a full
  // interval for its first index.
  const first = setImmediate(() => void tick());

  return {
    tick,
    stop(): void {
      clearInterval(timer);
      clearImmediate(first);
    },
  };
}
