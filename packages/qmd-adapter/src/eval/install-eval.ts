#!/usr/bin/env node
/**
 * Retrieval eval for any install of the brain, with no company corpus, floor or
 * query set: the business freezes a snapshot of its own export, and a timer
 * checks that search still finds what that snapshot holds.
 *
 *   install-eval freeze [--max-items N] [--force]
 *       Snapshot the export tree into <eval dir>/snapshot.tar.gz, build a
 *       known-item query set from it (queries.json, see known-item-dataset.ts)
 *       and pin both by SHA-256 in lock.json.
 *   install-eval run
 *       Verify the pins, build a THROWAWAY index from the snapshot (the live
 *       index is never read or written), run the queries through the production
 *       query path and compare Recall@10 with <eval dir>/floor.json. With no
 *       floor yet it writes floor.proposed.json and exits 3; the operator
 *       reviews it and renames it to floor.json.
 *
 * Paths (environment):
 *   TEAMKB_BASE_PATH    the brain directory (default ~/.teamkb)
 *   TEAMKB_EXPORT_DIR   the export tree to freeze (default <base>/kb-export)
 *   TEAMKB_EVAL_DIR     where the snapshot, queries, lock and floor live
 *                       (default <base>/eval)
 *   TEAMKB_ALERT_CMD    optional; called as `<severity> <topic> <text>` when a
 *                       run regresses (high) or cannot run (high). Contract:
 *                       umbrella 000-docs/042. Unset = print only.
 *
 * It measures the lexical arms (qmd BM25 and native FTS5). The dense arm needs
 * the separate embedding service and a full embedding of the snapshot, so it is
 * left out of this check.
 *
 * Exit: 0 floor held / frozen; 1 regressed or crashed; 2 cannot run (qmd
 * unavailable, pins missing or mismatched, empty index); 3 no floor yet;
 * 64 usage.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveTeamKbPath } from '@qmd-team-intent-kb/common';

import { QmdAdapter } from '../adapter.js';
import type { EvalDataset } from './eval-types.js';
import {
  checkFloors,
  evalCorpus,
  extractSnapshot,
  proposeFloor,
  sha256File,
  verifySnapshotAgainstLock,
  type GovernedFloor,
  type SnapshotLock,
} from './governed-eval-anchor.js';
import { formatStratifiedReport } from './stratified-report.js';
import {
  buildKnownItemDataset,
  DEFAULT_KNOWN_ITEMS,
  listExportedMemories,
} from './known-item-dataset.js';

// gzip, not zstd: tar and gzip are in every Debian base image, zstd is not.
export const SNAPSHOT_FILE = 'snapshot.tar.gz';
export const QUERIES_FILE = 'queries.json';
export const LOCK_FILE = 'lock.json';
export const FLOOR_FILE = 'floor.json';
export const PROPOSED_FLOOR_FILE = 'floor.proposed.json';
const ALERT_TOPIC = 'brain-eval';

/** The install's eval lock: the snapshot and query pins. */
export interface InstallEvalLock extends SnapshotLock {
  queriesSha256: string;
  queryCount: number;
}

export interface InstallEvalPaths {
  exportDir: string;
  evalDir: string;
}

export function resolveInstallEvalPaths(env: NodeJS.ProcessEnv = process.env): InstallEvalPaths {
  return {
    exportDir: env['TEAMKB_EXPORT_DIR'] || resolveTeamKbPath('kb-export'),
    evalDir: env['TEAMKB_EVAL_DIR'] || resolveTeamKbPath('eval'),
  };
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

function alert(severity: 'high' | 'info', text: string): void {
  const cmd = process.env['TEAMKB_ALERT_CMD'];
  if (!cmd) return;
  const r = spawnSync(cmd, [severity, ALERT_TOPIC, text], { timeout: 30_000, stdio: 'inherit' });
  if (r.status !== 0) console.error(`install-eval: the alert command did not accept the alert`);
}

/** Freeze the export into the eval dir. Returns the exit code. */
export function freeze(
  paths: InstallEvalPaths,
  options: { maxItems?: number; force?: boolean } = {},
): number {
  const { exportDir, evalDir } = paths;
  if (!existsSync(exportDir)) {
    console.error(`install-eval: export tree not found: ${exportDir}`);
    return 2;
  }
  mkdirSync(evalDir, { recursive: true, mode: 0o700 });
  const lockPath = join(evalDir, LOCK_FILE);
  if (existsSync(lockPath) && options.force !== true) {
    console.error(
      `install-eval: ${lockPath} exists. Refreezing replaces the snapshot, so the floor ` +
        'measured on the old one no longer applies; pass --force to do it anyway.',
    );
    return 64;
  }
  const dataset = buildKnownItemDataset(exportDir, { maxItems: options.maxItems });

  // The tarball holds kb-export/ at its root, whatever the export dir is named,
  // because the extractor expects that layout.
  const tarball = join(evalDir, SNAPSHOT_FILE);
  const partial = `${tarball}.partial`;
  execFileSync(
    'tar',
    [
      '--gzip',
      '-c',
      '-f',
      partial,
      '-C',
      dirname(exportDir),
      `--transform=s,^${basename(exportDir)},kb-export,`,
      basename(exportDir),
    ],
    { stdio: 'inherit' },
  );
  renameSync(partial, tarball);
  const queriesPath = join(evalDir, QUERIES_FILE);
  writeJson(queriesPath, dataset);

  const floorPath = join(evalDir, FLOOR_FILE);
  if (existsSync(floorPath)) {
    const superseded = join(evalDir, `floor.superseded-${Date.now()}.json`);
    renameSync(floorPath, superseded);
    console.log(`install-eval: the old floor no longer applies; kept as ${superseded}`);
  }
  const lock: InstallEvalLock = {
    schemaVersion: 1,
    tarballPath: tarball,
    sha256: sha256File(tarball),
    createdAtUtc: new Date().toISOString(),
    fileCount: listExportedMemories(exportDir).length,
    corpusNote: `Frozen from ${exportDir}; fileCount counts memories in the default search scope.`,
    queriesSha256: sha256File(queriesPath),
    queryCount: dataset.queries.length,
  };
  writeJson(lockPath, lock);
  console.log(
    `install-eval: froze ${exportDir} with ${dataset.queries.length} known-item queries ` +
      `(snapshot sha256 ${lock.sha256.slice(0, 12)}). Next: install-eval run`,
  );
  return 0;
}

/** Check the frozen snapshot against the floor. Returns the exit code. */
export async function run(paths: InstallEvalPaths): Promise<number> {
  const { evalDir } = paths;
  const lockPath = join(evalDir, LOCK_FILE);
  if (!existsSync(lockPath)) {
    console.error(`install-eval: no ${lockPath}; run "install-eval freeze" first`);
    return 2;
  }
  const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as InstallEvalLock;
  const tarball = join(evalDir, SNAPSHOT_FILE);
  const verdict = verifySnapshotAgainstLock(lock, tarball);
  if (!verdict.ok) {
    console.error(`install-eval: ${verdict.reason}`);
    alert('high', `Brain retrieval eval cannot run: the snapshot does not match its lock.`);
    return 2;
  }
  const queriesPath = join(evalDir, QUERIES_FILE);
  if (!existsSync(queriesPath) || sha256File(queriesPath) !== lock.queriesSha256) {
    console.error(`install-eval: ${queriesPath} is missing or does not match ${lockPath}`);
    alert('high', `Brain retrieval eval cannot run: the query set does not match its lock.`);
    return 2;
  }
  const dataset = JSON.parse(readFileSync(queriesPath, 'utf8')) as EvalDataset;

  // From here on the adapter sees only the throwaway base. Paths above were
  // resolved first, so the live brain's eval dir is not affected.
  const previousBase = process.env['TEAMKB_BASE_PATH'];
  const tmpBase = mkdtempSync(join(tmpdir(), 'teamkb-install-eval-'));
  process.env['TEAMKB_BASE_PATH'] = tmpBase;
  try {
    const exportDir = extractSnapshot(tarball, tmpBase, 'gzip');
    const probe = await new QmdAdapter({ tenantId: 'install-eval', exportDir }).health();
    if (!probe.available) {
      console.error('install-eval: qmd is not available to this process');
      alert('high', 'Brain retrieval eval cannot run: qmd is not available.');
      return 2;
    }
    const result = await evalCorpus(exportDir, 'install-known-item', { dataset });
    if (!result.ok) {
      console.error(`install-eval: ${result.reason}`);
      alert('high', `Brain retrieval eval cannot run: ${result.reason}`);
      return 2;
    }
    console.log(formatStratifiedReport(result.sr));

    const floorPath = join(evalDir, FLOOR_FILE);
    if (!existsSync(floorPath)) {
      const proposed = proposeFloor(result.sr, lock.sha256);
      proposed.note =
        'Proposed from the first run on this snapshot. Review it, then rename it to ' +
        `${FLOOR_FILE}; later runs fail when Recall@10 falls below it (minus epsilon).`;
      writeJson(join(evalDir, PROPOSED_FLOOR_FILE), proposed);
      console.log(
        `\nNO FLOOR YET: wrote ${join(evalDir, PROPOSED_FLOOR_FILE)}. Review it and rename it ` +
          `to ${FLOOR_FILE}.`,
      );
      return 3;
    }
    const floor = JSON.parse(readFileSync(floorPath, 'utf8')) as GovernedFloor;
    if (floor.snapshotSha256 !== lock.sha256) {
      console.error(
        `install-eval: ${floorPath} was measured on a different snapshot; refreeze or re-measure`,
      );
      alert('high', 'Brain retrieval eval cannot run: the floor belongs to another snapshot.');
      return 2;
    }
    const checks = checkFloors(result.sr, floor.floors, floor.epsilon);
    for (const c of checks) {
      console.log(
        `  ${c.held ? 'held' : 'REGRESSED'}  ${c.stratum.padEnd(12)} measured ` +
          `${c.measured.toFixed(4)}  floor ${c.floor.toFixed(4)}`,
      );
    }
    const regressed = checks.filter((c) => !c.held);
    if (regressed.length > 0) {
      alert(
        'high',
        `Brain retrieval regressed: ${regressed
          .map((c) => `${c.stratum} ${c.measured.toFixed(3)} < ${c.floor.toFixed(3)}`)
          .join(', ')}.`,
      );
      console.log('\nFLOOR REGRESSED');
      return 1;
    }
    console.log('\nFLOOR HELD');
    return 0;
  } finally {
    if (previousBase === undefined) delete process.env['TEAMKB_BASE_PATH'];
    else process.env['TEAMKB_BASE_PATH'] = previousBase;
    rmSync(tmpBase, { recursive: true, force: true });
  }
}

const USAGE = `usage: install-eval freeze [--max-items N] [--force]
       install-eval run`;

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const paths = resolveInstallEvalPaths();
  if (command === 'freeze') {
    let maxItems = DEFAULT_KNOWN_ITEMS;
    let force = false;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--force') force = true;
      else if (rest[i] === '--max-items' && /^\d+$/.test(rest[i + 1] ?? '')) {
        maxItems = Number(rest[++i]);
      } else {
        console.error(USAGE);
        return 64;
      }
    }
    return freeze(paths, { maxItems, force });
  }
  if (command === 'run' && rest.length === 0) return run(paths);
  console.error(USAGE);
  return 64;
}

// Compare real paths: in a deployed tree this file is reached through a
// package-manager symlink, and Node reports the module by its real path.
function isEntry(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntry()) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error('install-eval crashed:', err);
      process.exit(1);
    },
  );
}
