import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

import { availableParallelism, loadavg } from 'node:os';

// Same formula as loadScale() in packages/test-fixtures/src/load-scale.ts, kept
// inline because configuration may not import the test-fixtures package
// (dependency-cruiser invariant 5). Change both together.
function scaled(ms: number): number {
  const forced = Number(process.env['TEST_TIME_SCALE']);
  const factor =
    Number.isFinite(forced) && forced >= 1
      ? Math.min(10, Math.floor(forced))
      : Math.min(
          6,
          Math.max(1, Math.ceil(loadavg()[0]! / Math.max(1, availableParallelism()) + 0.5)),
        );
  return ms * factor;
}

export default defineConfig({
  test: {
    // File workers also launch bounded Node/qmd children. Limit file concurrency
    // to reduce competition; this does not reserve CPU capacity.
    maxWorkers: '50%',
    // Vitest's defaults (5 s per test, 10 s per hook), scaled by the machine's
    // current load so a busy shared box does not fail correct tests. Idle
    // machines and CI keep the defaults (packages/test-fixtures/src/load-scale.ts).
    testTimeout: scaled(5_000),
    hookTimeout: scaled(10_000),
    globalSetup: [
      fileURLToPath(new URL('./tests/support/fixture-global-setup.ts', import.meta.url)),
    ],
    setupFiles: [fileURLToPath(new URL('./tests/support/fixture-environment.ts', import.meta.url))],
    // Ambient live-lane markers cannot bypass the ordinary private baseline.
    env: { TEAMKB_TEST_LIVE_LANE: '0' },
    exclude: [
      '**/dist/**',
      '**/node_modules/**',
      '.claude/worktrees/**',
      // L4 integration suite has its own config (vitest.integration.config.ts).
      // It pulls Docker images via testcontainers — keep out of the fast loop.
      'tests/integration/**',
    ],
    // JUnit XML for Codecov Test Analytics (flaky-test detection, slow-test
    // ranking, failure trends). 'default' keeps the human-readable terminal
    // output the rest of the toolchain expects.
    reporters: ['default', ['junit', { outputFile: './test-results.junit.xml' }]],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov', 'json-summary'],
      reportsDirectory: 'coverage',
      thresholds: {
        lines: 80,
        branches: 70,
        functions: 75,
        statements: 80,
      },
      exclude: [
        '**/dist/**',
        '**/node_modules/**',
        '**/__tests__/**',
        '**/test-fixtures/**',
        '**/*.test.ts',
        '**/*.d.ts',
        '.claude/**',
      ],
    },
  },
});
