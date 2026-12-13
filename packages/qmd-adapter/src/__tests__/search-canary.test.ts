import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockQmdExecutor } from '../executor/mock-executor.js';
import { QmdAdapter } from '../adapter.js';
import {
  runSearchCanary,
  formatCanaryReport,
  DEFAULT_CANARY_CONTROLS,
} from '../canary/search-canary.js';

const TENANT = 'test-tenant';

/** A qmd `search --json` payload with `n` synthetic hits. */
function hitsJson(n: number): string {
  return JSON.stringify(
    Array.from({ length: n }, (_, i) => ({
      score: 0.9,
      file: `qmd://kb-curated/doc-${i}.md`,
      snippet: `snippet ${i}`,
    })),
  );
}

describe('runSearchCanary', () => {
  let mock: MockQmdExecutor;
  let adapter: QmdAdapter;
  let exportDir: string;

  beforeEach(() => {
    mock = new MockQmdExecutor();
    exportDir = mkdtempSync(join(tmpdir(), 'qmd-canary-test-'));
    adapter = new QmdAdapter({ tenantId: TENANT, exportDir, nativeIndexPath: ':memory:' }, mock);
  });

  afterEach(() => {
    rmSync(exportDir, { recursive: true, force: true });
  });

  it('is HEALTHY when every control returns hits', async () => {
    // One search per default control, each with hits.
    for (const _ of DEFAULT_CANARY_CONTROLS) mock.queueSuccess(hitsJson(3));

    const report = await runSearchCanary(adapter, TENANT);

    expect(report.healthy).toBe(true);
    expect(report.controls).toHaveLength(DEFAULT_CANARY_CONTROLS.length);
    expect(report.controls.every((c) => c.passed)).toBe(true);
  });

  it('is DEGRADED (the incident) when any control returns 0 hits', async () => {
    // First control OK, second returns an empty array (0 hits), rest OK.
    for (let i = 0; i < DEFAULT_CANARY_CONTROLS.length; i++) {
      mock.queueSuccess(hitsJson(i === 1 ? 0 : 2)); // index 1 = "SEARCH DEGRADED" signal
    }

    const report = await runSearchCanary(adapter, TENANT);

    expect(report.healthy).toBe(false);
    const failing = report.controls.filter((c) => !c.passed);
    expect(failing).toHaveLength(1);
    expect(failing[0]?.hits).toBe(0);
  });

  it('captures a failed search command per-control without throwing', async () => {
    for (let i = 0; i < DEFAULT_CANARY_CONTROLS.length; i++) {
      if (i === 1) mock.queueFailure('qmd exploded');
      else mock.queueSuccess(hitsJson(1));
    }

    const report = await runSearchCanary(adapter, TENANT);

    expect(report.healthy).toBe(false);
    const errored = report.controls.find((c) => c.error !== undefined);
    expect(errored?.passed).toBe(false);
    expect(errored?.error?.code).toBe('command_failed');
  });

  it('honors a custom minHits threshold', async () => {
    const report = await (async () => {
      mock.queueSuccess(hitsJson(1)); // 1 hit
      return runSearchCanary(adapter, TENANT, {
        controls: [{ query: 'needs at least two', minHits: 2 }],
      });
    })();

    expect(report.healthy).toBe(false);
    expect(report.controls[0]?.hits).toBe(1);
    expect(report.controls[0]?.minHits).toBe(2);
  });

  it('respects a tenant mismatch (fail-closed) as a degraded signal', async () => {
    // No mock responses queued: adapter.query short-circuits to [] on mismatch,
    // never touching the executor — so every control reads as 0 hits.
    const report = await runSearchCanary(adapter, 'WRONG-tenant', {
      controls: [{ query: 'anything' }],
    });

    expect(report.healthy).toBe(false);
    expect(report.controls[0]?.hits).toBe(0);
    expect(mock.commands).toHaveLength(0);
  });

  describe('heal', () => {
    it('reindexes on failure then re-checks, going green if the heal fixes it', async () => {
      const controls = [{ query: 'audit chain receipts' }];

      // Pass 1: empty index -> 0 hits (degraded).
      mock.queueSuccess(hitsJson(0));
      // Heal: reindex = ensureCollections (list + 5 adds) + update.
      mock.queueSuccess(''); // collection list
      for (let i = 0; i < 5; i++) mock.queueSuccess(''); // 5 adds
      mock.queueSuccess('Updated'); // update
      // Pass 2 (re-check): now returns hits.
      mock.queueSuccess(hitsJson(5));

      const report = await runSearchCanary(adapter, TENANT, { controls, heal: true });

      expect(report.healthy).toBe(true);
      expect(report.healed).toEqual({ attempted: true, reindexOk: true, recheckHealthy: true });
      expect(report.controls[0]?.hits).toBe(5);
    });

    it('stays degraded when the heal cannot fix it', async () => {
      const controls = [{ query: 'audit chain receipts' }];

      mock.queueSuccess(hitsJson(0)); // pass 1: degraded
      mock.queueSuccess(''); // heal: list
      for (let i = 0; i < 5; i++) mock.queueSuccess(''); // adds
      mock.queueSuccess('Updated'); // update
      mock.queueSuccess(hitsJson(0)); // pass 2: STILL 0 hits (e.g. empty kb-export)

      const report = await runSearchCanary(adapter, TENANT, { controls, heal: true });

      expect(report.healthy).toBe(false);
      expect(report.healed?.recheckHealthy).toBe(false);
    });
  });

  describe('staleness gate (D2)', () => {
    const controls = [{ query: 'audit chain receipts' }];

    it('fails the canary when measured staleness exceeds the threshold', async () => {
      mock.queueSuccess(hitsJson(3)); // controls pass — staleness alone fails the run

      const report = await runSearchCanary(adapter, TENANT, {
        controls,
        maxStalenessSeconds: 86_400,
        stalenessProbe: () => 90_000,
      });

      expect(report.healthy).toBe(false);
      expect(report.staleness).toEqual({
        stalenessSeconds: 90_000,
        maxStalenessSeconds: 86_400,
        passed: false,
      });
      expect(report.controls[0]?.passed).toBe(true);
    });

    it('passes when staleness is within the threshold', async () => {
      mock.queueSuccess(hitsJson(3));

      const report = await runSearchCanary(adapter, TENANT, {
        controls,
        maxStalenessSeconds: 86_400,
        stalenessProbe: () => 120,
      });

      expect(report.healthy).toBe(true);
      expect(report.staleness?.passed).toBe(true);
    });

    it('passes on unmeasured (null) staleness — fail-open before measurement starts', async () => {
      mock.queueSuccess(hitsJson(3));

      const report = await runSearchCanary(adapter, TENANT, {
        controls,
        maxStalenessSeconds: 86_400,
        stalenessProbe: () => null,
      });

      expect(report.healthy).toBe(true);
      expect(report.staleness).toEqual({
        stalenessSeconds: null,
        maxStalenessSeconds: 86_400,
        passed: true,
      });
    });

    it('degrades a throwing probe to unmeasured instead of crashing the canary', async () => {
      mock.queueSuccess(hitsJson(3));

      const report = await runSearchCanary(adapter, TENANT, {
        controls,
        maxStalenessSeconds: 86_400,
        stalenessProbe: () => {
          throw new Error('store locked');
        },
      });

      expect(report.healthy).toBe(true);
      expect(report.staleness?.stalenessSeconds).toBeNull();
    });

    it('emits no staleness block when the gate is not requested', async () => {
      mock.queueSuccess(hitsJson(3));
      const report = await runSearchCanary(adapter, TENANT, { controls });
      expect(report.staleness).toBeUndefined();
    });
  });
});

describe('runSearchCanary dense-coverage gate', () => {
  /** A stand-in adapter: controls always hit; dense pending is scripted. */
  function fakeAdapter(opts: {
    denseEnabled: boolean;
    pending: Array<{ pending: number; totalDocs: number } | null>;
  }) {
    const denseSync = vi.fn(async () => null);
    const adapter = {
      boundTenantId: TENANT,
      denseEnabled: opts.denseEnabled,
      densePending: vi.fn(() => opts.pending.shift() ?? null),
      search: {
        search: vi.fn(async () => ({ ok: true, value: [{ file: 'qmd://kb-curated/a.md' }] })),
      },
      ensureCollections: vi.fn(async () => ({ ok: true, value: [] })),
      update: vi.fn(async () => ({ ok: true, value: undefined })),
      denseSync,
    };
    return adapter as unknown as QmdAdapter & { denseSync: typeof denseSync };
  }
  const controls = [{ query: 'audit chain receipts' }];

  it('is skipped when not requested', async () => {
    const adapter = fakeAdapter({
      denseEnabled: true,
      pending: [{ pending: 900, totalDocs: 1000 }],
    });
    const report = await runSearchCanary(adapter, TENANT, { controls });
    expect(report.healthy).toBe(true);
    expect(report).not.toHaveProperty('dense');
  });

  it('is skipped when the adapter has no dense arm', async () => {
    const adapter = fakeAdapter({ denseEnabled: false, pending: [] });
    const report = await runSearchCanary(adapter, TENANT, { controls, maxDensePending: 0 });
    expect(report.healthy).toBe(true);
    expect(report).not.toHaveProperty('dense');
  });

  it('passes at or under the threshold', async () => {
    const adapter = fakeAdapter({ denseEnabled: true, pending: [{ pending: 5, totalDocs: 100 }] });
    const report = await runSearchCanary(adapter, TENANT, { controls, maxDensePending: 5 });
    expect(report.healthy).toBe(true);
    expect(report.dense).toEqual({ pending: 5, totalDocs: 100, maxPending: 5, passed: true });
  });

  it('fails over the threshold even when every control hits (the frozen dense index)', async () => {
    const adapter = fakeAdapter({
      denseEnabled: true,
      pending: [{ pending: 913, totalDocs: 19099 }],
    });
    const report = await runSearchCanary(adapter, TENANT, { controls, maxDensePending: 50 });
    expect(report.healthy).toBe(false);
    expect(report.dense?.passed).toBe(false);
    expect(report.controls.every((c) => c.passed)).toBe(true);
  });

  it('passes when the count cannot be taken', async () => {
    const adapter = fakeAdapter({ denseEnabled: true, pending: [null] });
    const report = await runSearchCanary(adapter, TENANT, { controls, maxDensePending: 0 });
    expect(report.healthy).toBe(true);
    expect(report.dense).toEqual({ pending: null, totalDocs: null, maxPending: 0, passed: true });
  });

  it('heals by reindexing (which syncs dense) and reports the re-measured count', async () => {
    const adapter = fakeAdapter({
      denseEnabled: true,
      pending: [
        { pending: 913, totalDocs: 19099 },
        { pending: 0, totalDocs: 19099 },
      ],
    });
    const report = await runSearchCanary(adapter, TENANT, {
      controls,
      maxDensePending: 50,
      heal: true,
    });
    expect(adapter.denseSync).toHaveBeenCalledTimes(1);
    expect(report.healthy).toBe(true);
    expect(report.healed).toEqual({ attempted: true, reindexOk: true, recheckHealthy: true });
    expect(report.dense).toEqual({ pending: 0, totalDocs: 19099, maxPending: 50, passed: true });
  });

  it('stays unhealthy when the heal leaves dense behind', async () => {
    const adapter = fakeAdapter({
      denseEnabled: true,
      pending: [
        { pending: 913, totalDocs: 19099 },
        { pending: 900, totalDocs: 19099 },
      ],
    });
    const report = await runSearchCanary(adapter, TENANT, {
      controls,
      maxDensePending: 50,
      heal: true,
    });
    expect(report.healthy).toBe(false);
    expect(report.healed?.recheckHealthy).toBe(false);
  });
});

describe('formatCanaryReport', () => {
  it('labels a healthy report', () => {
    const out = formatCanaryReport({
      healthy: true,
      tenantId: 'intent-solutions',
      controls: [{ query: 'audit chain receipts', minHits: 1, hits: 20, passed: true }],
    });
    expect(out).toContain('SEARCH HEALTHY');
    expect(out).toContain('[OK ]');
    expect(out).toContain('20 hits');
  });

  it('labels a degraded report with the failing control', () => {
    const out = formatCanaryReport({
      healthy: false,
      tenantId: 'local',
      controls: [{ query: 'governed brain backup', minHits: 1, hits: 0, passed: false }],
    });
    expect(out).toContain('SEARCH DEGRADED');
    expect(out).toContain('[FAIL]');
    expect(out).toContain('0 hits');
  });

  it('renders a failed staleness gate', () => {
    const out = formatCanaryReport({
      healthy: false,
      tenantId: 'local',
      controls: [{ query: 'audit chain receipts', minHits: 1, hits: 3, passed: true }],
      staleness: { stalenessSeconds: 90_000, maxStalenessSeconds: 86_400, passed: false },
    });
    expect(out).toContain('SEARCH DEGRADED');
    expect(out).toContain('index staleness -> 90000s (max 86400s)');
    expect(out).toContain('[FAIL] index staleness');
  });

  it('renders the dense gate', () => {
    const text = formatCanaryReport({
      healthy: false,
      tenantId: TENANT,
      controls: [],
      dense: { pending: 913, totalDocs: 19099, maxPending: 50, passed: false },
    });
    expect(text).toContain('[FAIL] dense pending -> 913 of 19099 docs (max 50)');
  });

  it('renders an uncounted dense gate as passing', () => {
    const text = formatCanaryReport({
      healthy: true,
      tenantId: TENANT,
      controls: [],
      dense: { pending: null, totalDocs: null, maxPending: 50, passed: true },
    });
    expect(text).toContain('[OK ] dense pending -> uncounted (max 50)');
  });

  it('renders an unmeasured staleness gate as passing', () => {
    const out = formatCanaryReport({
      healthy: true,
      tenantId: 'local',
      controls: [{ query: 'audit chain receipts', minHits: 1, hits: 3, passed: true }],
      staleness: { stalenessSeconds: null, maxStalenessSeconds: 86_400, passed: true },
    });
    expect(out).toContain('SEARCH HEALTHY');
    expect(out).toContain('index staleness -> unmeasured');
  });
});
