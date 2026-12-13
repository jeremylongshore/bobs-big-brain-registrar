import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FIXTURE_QMD_BINARY, fixtureQmdAvailable, scaled } from '@qmd-team-intent-kb/test-fixtures';

import {
  FLOOR_FILE,
  LOCK_FILE,
  PROPOSED_FLOOR_FILE,
  QUERIES_FILE,
  SNAPSHOT_FILE,
  freeze,
  run,
  type InstallEvalPaths,
} from '../eval/install-eval.js';

/**
 * The install eval end to end against the real qmd: freeze a small export,
 * propose a floor, hold it, and refuse a snapshot that no longer matches its
 * lock. The brain directory is a temp dir; nothing outside it is touched.
 */
const HAS_QMD = fixtureQmdAvailable();

let workDir: string;
let paths: InstallEvalPaths;

function memory(title: string, body: string): string {
  return `---\nid: "x"\ntitle: "${title}"\ncategory: "convention"\n---\n\n# ${title}\n\n${body}\n`;
}

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'install-eval-int-'));
  vi.stubEnv('TEAMKB_BASE_PATH', join(workDir, 'brain'));
  vi.stubEnv('TEAMKB_QMD_BIN', FIXTURE_QMD_BINARY);
  vi.stubEnv('TEAMKB_ALERT_CMD', '');
  paths = { exportDir: join(workDir, 'brain', 'kb-export'), evalDir: join(workDir, 'eval') };
  const curated = join(paths.exportDir, 'curated');
  const guides = join(paths.exportDir, 'guides');
  mkdirSync(curated, { recursive: true });
  mkdirSync(guides, { recursive: true });
  writeFileSync(
    join(curated, 'ferry.md'),
    memory('Harbor ferry departure schedule', 'Ferries leave the north pier hourly.'),
  );
  writeFileSync(
    join(curated, 'lamp.md'),
    memory('Lighthouse lamp maintenance log', 'The lamp lens is cleaned every Tuesday.'),
  );
  writeFileSync(
    join(guides, 'nets.md'),
    memory('Mending torn fishing nets', 'Use a netting needle and a sheet bend knot.'),
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(workDir, { recursive: true, force: true });
});

describe.skipIf(!HAS_QMD)('install eval ↔ real qmd', () => {
  it(
    'freezes, proposes a floor, holds it, and refuses a changed snapshot',
    async () => {
      expect(freeze(paths)).toBe(0);
      for (const f of [SNAPSHOT_FILE, QUERIES_FILE, LOCK_FILE]) {
        expect(existsSync(join(paths.evalDir, f))).toBe(true);
      }
      const queries = JSON.parse(readFileSync(join(paths.evalDir, QUERIES_FILE), 'utf8')) as {
        queries: unknown[];
      };
      expect(queries.queries).toHaveLength(3);

      // A second freeze would orphan any floor: it needs --force.
      expect(freeze(paths)).toBe(64);

      // First run: no floor yet, a proposal is written.
      expect(await run(paths)).toBe(3);
      const proposedPath = join(paths.evalDir, PROPOSED_FLOOR_FILE);
      const proposed = JSON.parse(readFileSync(proposedPath, 'utf8')) as {
        floors: Record<string, number>;
      };
      expect(proposed.floors['overall']).toBe(1);

      // The operator accepts it; the next run holds.
      renameSync(proposedPath, join(paths.evalDir, FLOOR_FILE));
      expect(await run(paths)).toBe(0);

      // The live export directory was never indexed into the brain base.
      expect(existsSync(join(workDir, 'brain', 'qmd-index'))).toBe(false);

      // A snapshot that no longer matches its lock is refused.
      writeFileSync(join(paths.evalDir, SNAPSHOT_FILE), 'not the frozen snapshot');
      expect(await run(paths)).toBe(2);
    },
    scaled(180_000),
  );

  it('refuses to run before anything is frozen', async () => {
    expect(await run(paths)).toBe(2);
  });

  it('refreezing with --force sets the old floor aside', () => {
    expect(freeze(paths)).toBe(0);
    writeFileSync(join(paths.evalDir, FLOOR_FILE), '{}');
    expect(freeze(paths, { force: true })).toBe(0);
    expect(existsSync(join(paths.evalDir, FLOOR_FILE))).toBe(false);
  });
});
