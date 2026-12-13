import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IndexRefresher, RefreshOutcome } from '../services/index-refresher.js';
import {
  parseRefreshIntervalSeconds,
  serializeRefresher,
  startStaleIndexRefresh,
  type StaleIndexRefresh,
} from '../services/stale-index-refresh.js';

const TENANT = 'acme';

function recordingRefresher(outcome: RefreshOutcome = { ok: true }) {
  const calls: string[] = [];
  const refresher: IndexRefresher = {
    refreshAfterPromotion: vi.fn(async (tenantId: string) => {
      calls.push(tenantId);
      return outcome;
    }),
  };
  return { refresher, calls };
}

const started: StaleIndexRefresh[] = [];
function start(opts: Parameters<typeof startStaleIndexRefresh>[0]): StaleIndexRefresh {
  const handle = startStaleIndexRefresh(opts);
  started.push(handle);
  return handle;
}
afterEach(() => {
  for (const handle of started.splice(0)) handle.stop();
  vi.useRealTimers();
});

describe('parseRefreshIntervalSeconds', () => {
  it('is off when unset, empty or zero', () => {
    expect(parseRefreshIntervalSeconds(undefined)).toBeNull();
    expect(parseRefreshIntervalSeconds('')).toBeNull();
    expect(parseRefreshIntervalSeconds('  ')).toBeNull();
    expect(parseRefreshIntervalSeconds('0')).toBeNull();
  });

  it('accepts whole seconds within range, including both bounds', () => {
    expect(parseRefreshIntervalSeconds('60')).toBe(60);
    expect(parseRefreshIntervalSeconds(' 10 ')).toBe(10);
    expect(parseRefreshIntervalSeconds('86400')).toBe(86_400);
  });

  it.each(['9', '86401', '-5', '1.5', '60s', 'abc', '1e3'])(
    'refuses %j rather than guessing',
    (raw) => {
      expect(() => parseRefreshIntervalSeconds(raw)).toThrow(
        /TEAMKB_INDEX_REFRESH_INTERVAL_SECONDS/,
      );
    },
  );
});

describe('startStaleIndexRefresh', () => {
  it('does nothing while the index is fresh', async () => {
    const { refresher, calls } = recordingRefresher();
    const handle = start({ refresher, tenantId: TENANT, staleness: () => 0, intervalSeconds: 60 });
    expect(await handle.tick()).toEqual({ action: 'fresh' });
    expect(calls).toEqual([]);
  });

  it('refreshes the bound tenant when the index is behind', async () => {
    const { refresher, calls } = recordingRefresher();
    const handle = start({ refresher, tenantId: TENANT, staleness: () => 42, intervalSeconds: 60 });
    expect(await handle.tick()).toEqual({ action: 'refreshed', outcome: { ok: true } });
    expect(calls).toEqual([TENANT]);
  });

  it('refreshes when staleness was never measured, so a new server builds its first index', async () => {
    const { refresher, calls } = recordingRefresher();
    const handle = start({
      refresher,
      tenantId: TENANT,
      staleness: () => null,
      intervalSeconds: 60,
    });
    await handle.tick();
    expect(calls).toEqual([TENANT]);
  });

  it('reports a failed refresh and keeps running, without throwing', async () => {
    const { refresher } = recordingRefresher({ ok: false, error: 'QMD_FAILED: boom' });
    const log = vi.fn();
    const handle = start({
      refresher,
      tenantId: TENANT,
      staleness: () => 5,
      intervalSeconds: 60,
      log,
    });
    expect(await handle.tick()).toEqual({
      action: 'refreshed',
      outcome: { ok: false, error: 'QMD_FAILED: boom' },
    });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('QMD_FAILED: boom'));
  });

  it('turns a thrown refresh into a failed outcome', async () => {
    const refresher: IndexRefresher = {
      refreshAfterPromotion: () => Promise.reject(new Error('disk full')),
    };
    const log = vi.fn();
    const handle = start({
      refresher,
      tenantId: TENANT,
      staleness: () => 5,
      intervalSeconds: 60,
      log,
    });
    expect(await handle.tick()).toEqual({
      action: 'refreshed',
      outcome: { ok: false, error: 'disk full' },
    });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('disk full'));
  });

  it('skips a tick while the previous refresh is still running', async () => {
    let release!: () => void;
    const refresher: IndexRefresher = {
      refreshAfterPromotion: vi.fn(
        () =>
          new Promise<RefreshOutcome>((resolve) => {
            release = () => resolve({ ok: true });
          }),
      ),
    };
    const handle = start({ refresher, tenantId: TENANT, staleness: () => 5, intervalSeconds: 60 });
    const first = handle.tick();
    expect(await handle.tick()).toEqual({ action: 'busy' });
    release();
    expect(await first).toEqual({ action: 'refreshed', outcome: { ok: true } });
    expect(refresher.refreshAfterPromotion).toHaveBeenCalledTimes(1);
  });

  it('checks once at start and then on every interval until stopped', async () => {
    vi.useFakeTimers();
    const { refresher, calls } = recordingRefresher();
    const handle = start({ refresher, tenantId: TENANT, staleness: () => 5, intervalSeconds: 30 });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls).toHaveLength(3);
    handle.stop();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(calls).toHaveLength(3);
  });
});

describe('serializeRefresher', () => {
  it('runs refreshes one at a time, in call order', async () => {
    const events: string[] = [];
    const releases: Array<() => void> = [];
    const inner: IndexRefresher = {
      refreshAfterPromotion: (tenantId: string) =>
        new Promise<RefreshOutcome>((resolve) => {
          events.push(`start:${tenantId}`);
          releases.push(() => {
            events.push(`end:${tenantId}`);
            resolve({ ok: true });
          });
        }),
    };
    const serial = serializeRefresher(inner);
    const a = serial.refreshAfterPromotion('a');
    const b = serial.refreshAfterPromotion('b');
    await vi.waitFor(() => expect(events).toEqual(['start:a']));
    releases[0]!();
    await a;
    await vi.waitFor(() => expect(events).toEqual(['start:a', 'end:a', 'start:b']));
    releases[1]!();
    await b;
    expect(events).toEqual(['start:a', 'end:a', 'start:b', 'end:b']);
  });

  it('keeps serving after one refresh rejects', async () => {
    let call = 0;
    const inner: IndexRefresher = {
      refreshAfterPromotion: () =>
        ++call === 1 ? Promise.reject(new Error('first fails')) : Promise.resolve({ ok: true }),
    };
    const serial = serializeRefresher(inner);
    await expect(serial.refreshAfterPromotion(TENANT)).rejects.toThrow('first fails');
    await expect(serial.refreshAfterPromotion(TENANT)).resolves.toEqual({ ok: true });
  });
});
