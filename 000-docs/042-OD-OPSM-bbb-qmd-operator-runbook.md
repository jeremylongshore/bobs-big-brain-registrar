# 042-OD-OPSM — Bob's Big Brain + Tobi qmd operator runbook

**Status:** Active
**Date:** 2026-08-02
**Audience:** operators / agents on a box with `~/.teamkb`

## Product shape

| Layer    | What                                 | Who owns it                   |
| -------- | ------------------------------------ | ----------------------------- |
| Retrieve | **Tobi's qmd** (`@tobilu/qmd`)       | Upstream; we pin + Dependabot |
| Govern   | INTKB → `teamkb.db` + export + audit | Intent Solutions              |
| Compile  | ICO (optional)                       | Intent Solutions              |
| Package  | `bobs-big-brain-plugin` MCP          | Intent Solutions              |

**Do not fork qmd** for branding. The product is Bob's Big Brain; the engine is attributed ("Powered by tobi/qmd").

## Personal qmd vs team brain

|                              | Personal                        | Team brain (BBB)                                      |
| ---------------------------- | ------------------------------- | ----------------------------------------------------- |
| Binary on this monorepo      | —                               | Prefer `node_modules/.bin/qmd` (**pin**, today 2.5.3) |
| Bare PATH (`~/.bun/bin/qmd`) | Often **2.0.1**, empty index    | **Wrong home** if used without XDG                    |
| Config / index               | `~/.config/qmd`, `~/.cache/qmd` | `~/.teamkb/qmd-index/<tenant>/{config,cache}`         |
| Wrapper                      | —                               | **`scripts/bbb-qmd`**                                 |

## Commands

```bash
# From qmd-team-intent-kb checkout after pnpm install:
./scripts/bbb-qmd --which          # show binary + XDG + tenant
./scripts/bbb-qmd status           # should show ~2k docs for intent-solutions
./scripts/bbb-qmd search -- SOPS

# Search health (fail loud if index empty/stale):
pnpm search-canary                 # exit 1 if degraded
pnpm search-canary -- --heal       # reindex from kb-export then re-check
# (or) node packages/qmd-adapter/dist/cli.js canary --heal

# Rebuild derived index only (never touches teamkb.db):
pnpm reindex
```

Tenant default: `TEAMKB_TENANT_ID=intent-solutions`.

### Reindex time limit and failure messages

Index-maintenance qmd calls (`update`, `embed`, `cleanup`, `collection add`)
are limited to **10 minutes** by default; search and other interactive calls
keep 30 s. A cold `qmd update` of the ~18k-document corpus took 130 s at load
~3.5 on the 8-core dev box (2026-10-11), and runs past a minute at load ~12.
Raise the limit with `TEAMKB_QMD_TIMEOUT_MS=<ms>` or
`pnpm reindex -- --timeout-ms <ms>` (the flag wins; `canary --heal` accepts
it too). A malformed value exits 2 instead of silently using the default.

On a timeout the adapter terminates qmd's whole process group (SIGTERM, then
SIGKILL after 5 s) and waits for it to exit **before** it reports, so no
orphaned `qmd update` keeps writing the index after `reindex FAILED`. If the
group is still not confirmed gone 2 s after SIGKILL, the timeout message says
so (`WARNING: its process group could not be confirmed gone`) — check for a
stray `qmd` process before re-running. A Ctrl-C, SIGTERM or SIGHUP to the CLI
SIGTERMs any live qmd group before the CLI itself exits.
Failures now say what happened:

- `timeout: qmd update timed out after 600.2s (limit 600000 ms); …` — raise the limit.
- `command_failed: qmd update exited with code N; stderr: <last lines>` — read the stderr tail.
- `command_failed: qmd update was killed by SIGKILL …` — something outside the adapter killed it (OOM?).
- `command_failed: qmd update produced more than … bytes of output …` — runaway output; the group was terminated.
- `not_available: …` — the binary could not be found or started; the message names the fix.

## Scheduled reindex and self-heal

The qmd index is derived state. A successful compile is not enough to prove
that promoted memories are searchable, so the Registrar ships
`bin/bbb-reindex-heal.sh`. It runs the known-positive canary with `--heal` for
both `intent-solutions` and `local`, using the pinned workspace qmd binary when
available and requiring qmd `2.5.3`. It exits non-zero if either tenant is still unhealthy after one
reindex attempt; the runtime library (`~/bin/lib/intent-runtime.sh`, formerly `notify-lib.sh`) turns that failure into a `bbb-reindex-heal`
failure page and maintains the `.beat`/`.ok` liveness markers.

Scheduled jobs must run a deployed copy of reviewed main, never the working
checkout (the script's `REGISTRAR_ROOT` default). On the dev box the deployed
Registrar is the detached worktree `~/.local/lib/bbb/registrar-main` with its
adapter built, and `~/bin/bbb-reindex-heal.sh` is a two-line shim into it:

```bash
cat > ~/bin/bbb-reindex-heal.sh <<'SHIM'
#!/usr/bin/env bash
export BBB_REGISTRAR_ROOT="${BBB_REGISTRAR_ROOT:-$HOME/.local/lib/bbb/registrar-main}"
exec "$BBB_REGISTRAR_ROOT/bin/bbb-reindex-heal.sh" "$@"
SHIM
chmod 0755 ~/bin/bbb-reindex-heal.sh
TEAMKB_BASE_PATH="$HOME/.teamkb" ~/bin/bbb-reindex-heal.sh
```

The teamkb nightly compile runs this as its post-compile gate and fails the
night when it is missing. The staleness half of the canary only clears when
govern records index completion (`markIndexed`), which local-mode govern does
from bobs-big-brain-plugin #103 onward.

The user timer templates are `scripts/systemd/bbb-reindex-heal.{service,timer}`.
Mission Control owns installation and enablement after the compile window; the
timer must run from the same user that owns `~/.teamkb` and `~/bin`.

Useful overrides for a disposable fixture or a controlled drill:

```bash
BBB_REGISTRAR_ROOT=/path/to/bobs-big-brain-registrar \
BBB_REINDEX_TENANTS='intent-solutions local' \
BBB_REINDEX_MAX_STALENESS_SECONDS=86400 \
BBB_REINDEX_DENSE_TENANTS='intent-solutions' \
BBB_REINDEX_MAX_DENSE_PENDING=50 \
~/bin/bbb-reindex-heal.sh
```

Verification is outcome-based: each tenant must report all six known-positive
controls healthy after the optional heal. A zero exit from the surrounding
compile job does not bypass this check.

**Dense coverage.** For each tenant named in `BBB_REINDEX_DENSE_TENANTS`
(none by default) the canary also counts exported memories with no current
embedding and fails above `BBB_REINDEX_MAX_DENSE_PENDING` (default 50); the heal
then reindexes, which syncs dense, and re-counts. Name only tenants that keep a
dense index: a tenant whose dense index was never built would fail the gate and
start a full embedding run inside the heal. The gate exists because the dense
arm fails open to keyword search, so a frozen dense index is otherwise silent
(the live one took no new memories from 2026-10-23 to 2026-12-13). Documents the
embedder refuses stay pending, which is why the threshold is not zero.

## Auto-update when Tobi releases

1. Dependabot weekly opens PR when `@tobilu/qmd` bumps (not ignored).
2. CI runs adapter tests + retrieval eval + canary against workspace bin.
3. Merge pin → operators use `bbb-qmd` (pinned bin), not stale PATH.
4. Plugin `gsb.lock.json` retrieve version bumped on plugin release after smoke.

## MCP / agent search

`brain_search` already uses the adapter (tenant XDG + `qmd search --json`).  
If search returns empty: run `pnpm search-canary -- --heal`, confirm `bbb-qmd status`.

## Onboarding eval

See `000-docs/043-OD-EVAL-onboarding-qbank-v1.md` for the outsider question bank and baseline.

## Broad and bulk spool admission

Spool files carrying more than 100 candidates, or any candidate stamped
`source: bulk_import`, are broad-import material. Registrar refuses them before
insertion unless the manifest has a verified `batchReceipt` with:

- `batchId`, `tenantId`, and discovery `scope` (`wiki`, `outputs`, or `all`)
- the expected `candidateCount` and a producer-declared `maxCandidates` ceiling
- the expected `source` and `trustLevel` for every JSONL line
- a `candidateIds` list matching the JSONL exactly

The accepted batch ID is persisted in `candidates.import_batch_id` and in the
`import_batches` ledger. The CLI exits non-zero and reports
`BATCH_ADMISSION_REJECTED`; the edge daemon records the refusal in its cycle
errors. The rejected spool file is left in place for remediation. Do not delete
it as a cleanup step.

Recovery:

1. Inspect the sidecar without editing the source file:
   `jq '.batchReceipt, (.candidateIds | length)' spool-*.jsonl.manifest.json`.
2. Compare the receipt count, ceiling, tenant, source, and trust stamp to the
   JSONL producer output. A changed JSONL file also fails the SHA-256 manifest
   check and is quarantined separately.
3. Regenerate the spool file from the producer with an explicit batch receipt,
   or preserve the rejected file for the legacy-corpus review in
   `bd_000-projects-gpg9.2`. Re-run `curator-cli ingest` only after the receipt
   and manifest are valid.

The decision record and evidence split are in
`000-docs/052-AT-DECR-reference-import-flood-2026-08-02.md`.
