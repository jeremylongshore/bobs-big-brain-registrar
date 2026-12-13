#!/usr/bin/env node
/**
 * CLI: reindex + search-health canary for a tenant's governed qmd index.
 *
 *   node dist/cli.js reindex            # rebuild the derived qmd-index from kb-export (idempotent)
 *   node dist/cli.js reindex --timeout-ms 1200000
 *                                       # per-call limit for qmd update / collection add
 *                                       # (also accepted by `canary --heal`; overrides
 *                                       # TEAMKB_QMD_TIMEOUT_MS; default 600000 = 10 min)
 *   node dist/cli.js canary             # run known-positive controls; exit 1 if any returns 0 hits
 *   node dist/cli.js canary --heal      # canary; on failure, reindex once and re-check
 *   node dist/cli.js scrub-index [--dry-run] [--json] [--scan-fragments-file <path>]
 *                                       # remove text that is no longer exported (e.g. after a
 *                                       # governed redaction) from EVERY tenant's derived index
 *                                       # under <base>/qmd-index — see scrub-index-cli.ts
 *   node dist/cli.js canary --max-staleness-seconds 86400
 *                                       # ALSO fail if a promotion has waited longer than the
 *                                       # threshold to become searchable (D2 staleness gate;
 *                                       # measured from TEAMKB_DB_PATH / <base>/teamkb.db when
 *                                       # present — no brain DB → gate reports "unmeasured" and
 *                                       # passes, so the CI fixture canary stays green)
 *   node dist/cli.js canary --max-dense-pending 50
 *                                       # ALSO fail if more than 50 exported docs have no
 *                                       # current embedding (dense-coverage gate; skipped
 *                                       # when dense is off). With --heal, the reindex
 *                                       # syncs dense before the re-check.
 *
 * Tenant + paths resolve from the same env the rest of INTKB uses:
 *   TEAMKB_TENANT_ID  (default: intent-solutions — the live brain's tenant)
 *   TEAMKB_BASE_PATH  (default: ~/.teamkb)         → exportDir = <base>/kb-export
 *   TEAMKB_EXPORT_DIR (overrides exportDir)
 *   TEAMKB_DENSE_ENABLED (default: true; set false only for emergency rollback)
 *   TEAMKB_QMD_TIMEOUT_MS (default: 600000) — limit for index-maintenance qmd
 *                     calls. On expiry the whole qmd process group is
 *                     terminated (SIGTERM, SIGKILL after 5 s) before the CLI
 *                     reports, so no orphaned `qmd update` keeps writing.
 *
 * Why (bead compile-then-govern-e06.13 / risk register R11 / umbrella #27):
 * `brain_search` degrades to an EMPTY result on a missing/misrouted index
 * instead of erroring, so a broken index is invisible at the tool surface —
 * exactly the "SEARCH DEGRADED, 0 hits on known-positive controls" incident.
 * `canary` turns that silent failure into a non-zero exit code so CI / the
 * nightly / an operator sees it; `reindex` is the repeatable, idempotent
 * rebuild of the derived lexical + dense indexes (never touches teamkb.db or
 * brain/raw).
 */
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';
import { getTeamKbBasePath } from '@qmd-team-intent-kb/common';
import { IndexStateRepository } from '@qmd-team-intent-kb/store';
import { QmdAdapter } from './adapter.js';
import { getDefaultDenseConfig, parseTimeoutMs, QMD_TIMEOUT_ENV } from './config.js';
import type { StalenessProbe } from './types.js';
import { reindex } from './reindex/reindex.js';
import { runSearchCanary, formatCanaryReport } from './canary/search-canary.js';
import { runScrubIndex } from './scrub/scrub-index-cli.js';

/** Default tenant — the live brain's tenant (matches apps/api and the nightly MCP config). */
export const DEFAULT_CLI_TENANT = 'intent-solutions';

/** Resolve tenant + export dir from env, mirroring the MCP/API resolvers. */
export function resolveCliContext(env: NodeJS.ProcessEnv = process.env): {
  tenantId: string;
  exportDir: string;
} {
  const tenantId = env['TEAMKB_TENANT_ID']?.trim() || DEFAULT_CLI_TENANT;
  // Trim + non-empty guard: a blank/whitespace-only TEAMKB_EXPORT_DIR is still
  // truthy, and `resolve('')` collapses to process.cwd() — reading/writing the
  // qmd collections in the wrong directory. Fall back to the default instead.
  const rawExportDir = env['TEAMKB_EXPORT_DIR']?.trim();
  const exportDir = rawExportDir ? resolve(rawExportDir) : join(getTeamKbBasePath(), 'kb-export');
  return { tenantId, exportDir };
}

/** Injectable seams so tests can drive `run` without a real qmd binary. */
export interface CliDeps {
  env?: NodeJS.ProcessEnv;
  log?: (msg: string) => void;
  errLog?: (msg: string) => void;
  /**
   * Adapter factory — defaults to the real `QmdAdapter`; tests inject a fake.
   * `maintenanceTimeout` is the resolved `--timeout-ms` / TEAMKB_QMD_TIMEOUT_MS
   * value (undefined = the adapter default).
   */
  makeAdapter?: (
    tenantId: string,
    exportDir: string,
    opts?: { maintenanceTimeout?: number },
  ) => QmdAdapter;
  /**
   * Staleness-probe factory for the canary's D2 gate — defaults to
   * {@link makeStoreStalenessProbe} (reads the live brain DB read-only); tests
   * inject a fake.
   */
  makeStalenessProbe?: (tenantId: string, env: NodeJS.ProcessEnv) => StalenessProbe;
}

/**
 * Build a staleness probe over the governed store (D2).
 *
 * Resolves the brain DB the same way apps/api does (`TEAMKB_DB_PATH`, else
 * `<base>/teamkb.db`) and opens it READ-ONLY — a canary must never create or
 * migrate a database as a side effect. Any failure (no DB file — e.g. the CI
 * fixture brain — missing `index_state` table on an old store, locked file)
 * degrades to `null` = unmeasured, which passes the gate.
 */
export function makeStoreStalenessProbe(
  tenantId: string,
  env: NodeJS.ProcessEnv = process.env,
): StalenessProbe {
  return () => {
    const dbPath = env['TEAMKB_DB_PATH']?.trim() || join(getTeamKbBasePath(), 'teamkb.db');
    if (!existsSync(dbPath)) return null;
    let db: Database.Database | undefined;
    try {
      db = new Database(dbPath, { readonly: true, fileMustExist: true });
      return new IndexStateRepository(db).stalenessSeconds(tenantId);
    } catch {
      return null;
    } finally {
      db?.close();
    }
  };
}

/**
 * Dispatch a CLI invocation. Returns the process exit code (0 = ok, 1 = failure/
 * degraded, 2 = usage error) so `main` and tests share one code path.
 */
export async function run(argv: string[], deps: CliDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const log = deps.log ?? console.log;
  const errLog = deps.errLog ?? console.error;
  const makeAdapter =
    deps.makeAdapter ??
    ((tenantId: string, exportDir: string, opts?: { maintenanceTimeout?: number }) =>
      new QmdAdapter({
        tenantId,
        exportDir,
        dense: getDefaultDenseConfig(env),
        maintenanceTimeout: opts?.maintenanceTimeout,
      }));

  const [command, ...rest] = argv;
  const { tenantId, exportDir } = resolveCliContext(env);

  // Before any adapter exists: constructing one opens (and may create) the
  // native index read-write, which a dry run must not do and a scrub must not
  // compete with.
  if (command === 'scrub-index') {
    return runScrubIndex(rest, { exportDir, log, errLog });
  }

  // qmd maintenance-call limit: --timeout-ms beats TEAMKB_QMD_TIMEOUT_MS beats
  // the 10-minute default. A malformed value is a usage error (exit 2), never
  // a silent fallback — an operator who raised the limit must get that limit.
  const timeout = resolveCliTimeout(rest, env);
  if (!timeout.ok) {
    errLog(timeout.message);
    return 2;
  }
  const adapter = makeAdapter(tenantId, exportDir, {
    maintenanceTimeout: timeout.value,
  });

  if (command === 'reindex') {
    const result = await reindex(adapter);
    if (!result.ok) {
      errLog(`reindex FAILED (tenant=${tenantId}): ${result.error.code}: ${result.error.message}`);
      return 1;
    }
    const { collectionsCreated, indexUpdated, dense } = result.value;
    const denseSummary =
      dense === undefined
        ? 'dense=disabled'
        : `dense={embedded:${dense.embedded},removed:${dense.removed},skipped:${dense.skipped},totalDocs:${dense.totalDocs},serviceDown:${dense.serviceDown}}`;
    log(
      `reindex OK (tenant=${tenantId}): collectionsCreated=[${collectionsCreated.join(', ')}], indexUpdated=${indexUpdated}, ${denseSummary}`,
    );
    return 0;
  }

  if (command === 'canary') {
    const heal = rest.includes('--heal');

    // D2 staleness gate: opt-in via --max-staleness-seconds. An invalid value
    // is a usage error (exit 2), NOT a silently skipped gate — a typo'd
    // threshold must never disable the assertion it was meant to enforce.
    let maxStalenessSeconds: number | undefined;
    const maxIdx = rest.indexOf('--max-staleness-seconds');
    if (maxIdx !== -1) {
      const raw = rest[maxIdx + 1];
      const value = raw === undefined ? Number.NaN : Number(raw);
      if (!Number.isFinite(value) || value < 0) {
        errLog('usage: qmd-index canary [--heal] [--max-staleness-seconds <non-negative seconds>]');
        return 2;
      }
      maxStalenessSeconds = value;
    }
    // Dense-coverage gate: opt-in via --max-dense-pending. Same rule as the
    // staleness gate: an invalid value is a usage error, never a skipped gate.
    let maxDensePending: number | undefined;
    const denseIdx = rest.indexOf('--max-dense-pending');
    if (denseIdx !== -1) {
      const raw = rest[denseIdx + 1];
      const value = raw === undefined || !/^\d+$/.test(raw) ? Number.NaN : Number(raw);
      if (!Number.isSafeInteger(value)) {
        errLog('usage: qmd-index canary [--heal] [--max-dense-pending <whole number of docs>]');
        return 2;
      }
      maxDensePending = value;
    }
    const stalenessProbe =
      maxStalenessSeconds !== undefined
        ? (deps.makeStalenessProbe ?? makeStoreStalenessProbe)(tenantId, env)
        : undefined;

    const report = await runSearchCanary(adapter, tenantId, {
      heal,
      maxStalenessSeconds,
      stalenessProbe,
      maxDensePending,
    });
    log(formatCanaryReport(report));
    return report.healthy ? 0 : 1;
  }

  errLog(
    'usage: qmd-index <reindex [--timeout-ms <ms>]|canary [--heal] [--timeout-ms <ms>] [--max-staleness-seconds <seconds>] [--max-dense-pending <docs>]|scrub-index [--dry-run] [--json] [--scan-fragments-file <path>]>',
  );
  return 2;
}

/**
 * Resolve the maintenance timeout from `--timeout-ms <ms>` (wins) or
 * TEAMKB_QMD_TIMEOUT_MS. `value: undefined` means neither was given.
 */
export function resolveCliTimeout(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): { ok: true; value: number | undefined } | { ok: false; message: string } {
  const idx = args.indexOf('--timeout-ms');
  if (idx !== -1) {
    const raw = args[idx + 1];
    const v = parseTimeoutMs(raw);
    if (v !== null) return { ok: true, value: v };
    return {
      ok: false,
      message:
        raw === undefined
          ? 'usage: --timeout-ms <positive integer milliseconds> (missing value after --timeout-ms)'
          : `usage: --timeout-ms <positive integer milliseconds> (got "${raw}")`,
    };
  }
  const raw = env[QMD_TIMEOUT_ENV];
  if (raw === undefined || raw.trim() === '') return { ok: true, value: undefined };
  const v = parseTimeoutMs(raw);
  return v === null
    ? {
        ok: false,
        message: `${QMD_TIMEOUT_ENV} must be a positive integer number of milliseconds (got "${raw}")`,
      }
    : { ok: true, value: v };
}

/** Entry point — resolves the exit code and terminates the process. */
export async function main(): Promise<void> {
  const code = await run(process.argv.slice(2));
  process.exit(code);
}

// Direct-execution guard: run `main()` only when this module is the process
// entry (`node dist/cli.js ...`), NOT when imported by tests — the ESM
// equivalent of `require.main === module`. Convert this module's `import.meta.url`
// to a filesystem path with `fileURLToPath` and compare to the invoked script
// path. Building a `file://${argv[1]}` string by hand is fragile: `import.meta.url`
// is URL-encoded (spaces → `%20`) while `argv[1]` is a raw path, so paths with
// spaces/special chars — or Windows backslash separators — would never match.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  void main();
}
