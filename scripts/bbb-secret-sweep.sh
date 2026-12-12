#!/usr/bin/env bash
# bbb-secret-sweep.sh — read-only secret sweep of the governed brain, against a
# baseline of accepted findings.
#
# Runs `curator secret-sweep` (opens the database read-only) over every curated
# memory in every lifecycle state with the high-precision patterns only, and
# compares the finding ids with a baseline. It fails, and alerts, only when a
# finding is not in the baseline or the sweep cannot run. It is the backstop
# behind the promotion gate's own secret check.
#
# The output never contains secret text: the curator prints id, title,
# lifecycle, category and pattern names, and this script logs only ids,
# lifecycle, category and pattern names.
#
# Excluded on purpose (measured on a 17,902-memory brain): heroku-api-key
# (matched plain UUIDs), high-entropy-hex (matched git and sha256 hashes),
# generic-api-key (word fragments) and env-secret (a documentation
# placeholder). Re-enable one only after fixing its precision.
#
# Baseline: $STATE_DIR/baseline.txt, one memory id per line ('#' comments
# allowed). An id belongs there only while a known finding awaits governed
# redaction; an empty baseline is the goal.
#
# Settings (environment; systemd: examples/secret-sweep.env.example):
#   TEAMKB_TENANT_ID        required; there is no default tenant
#   TEAMKB_DB_PATH          default $TEAMKB_BASE_PATH/teamkb.db (base ~/.teamkb)
#   BBB_REGISTRAR_ROOT      default: the checkout this script sits in; its
#                           apps/curator/dist must be built
#   BBB_SECRET_SWEEP_STATE  default ~/.local/state/bbb-secret-sweep
#   BBB_NODE_BIN            default: node on PATH
#   TEAMKB_ALERT_CMD        optional; called as `<cmd> high brain-security <text>`
#                           on a new finding or a failed sweep (contract: umbrella
#                           000-docs/042). Unset: the verdict is logged and the
#                           exit code reports it.
#
# Usage: bbb-secret-sweep.sh [--check-only]   (--check-only prints the verdict
# and never alerts)
# Exit: 0 no finding outside the baseline; 1 new finding or the sweep could not
# run; 2 configuration missing.
set -uo pipefail
umask 077
export PATH="/usr/local/bin:/usr/bin:/bin:${PATH:-}"

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="${BBB_REGISTRAR_ROOT:-$(dirname "$here")}"
tenant="${TEAMKB_TENANT_ID:-}"
db="${TEAMKB_DB_PATH:-${TEAMKB_BASE_PATH:-$HOME/.teamkb}/teamkb.db}"
state="${BBB_SECRET_SWEEP_STATE:-$HOME/.local/state/bbb-secret-sweep}"
node_bin="${BBB_NODE_BIN:-node}"
cli="$root/apps/curator/dist/main.js"
patterns=(prose-password url-embedded-credentials aws-key github-token slack-token pem-key
  jwt gcp-service-account azure-connection-string connection-string
  mysql-connection-string postgres-connection-string base64-auth)

check_only=0
[ "${1:-}" = "--check-only" ] && check_only=1

alert() {
  [ "$check_only" -eq 0 ] || return 0
  [ -n "${TEAMKB_ALERT_CMD:-}" ] || return 0
  "$TEAMKB_ALERT_CMD" high brain-security "$1" >/dev/null 2>&1 ||
    echo "bbb-secret-sweep: TEAMKB_ALERT_CMD did not accept the alert" >&2
}

if [ -z "$tenant" ]; then
  echo "bbb-secret-sweep: TEAMKB_TENANT_ID is not set (there is no default tenant)" >&2
  alert "bbb-secret-sweep cannot run: TEAMKB_TENANT_ID is not set"
  exit 2
fi
if ! { mkdir -p "$state" && chmod 700 "$state"; }; then
  echo "bbb-secret-sweep: cannot create the state directory $state" >&2
  exit 2
fi
log="$state/last-run.log"
history="$state/history.log"
baseline="$state/baseline.txt"
out="$state/last-sweep.json"
[ -f "$baseline" ] || : >"$baseline"

args=()
for p in "${patterns[@]}"; do args+=(--pattern "$p"); done

rc=0
{
  echo "=== bbb-secret-sweep $(date -u +%FT%TZ) · tenant=$tenant · registrar=$root ==="
  if [ ! -f "$cli" ]; then
    echo "FATAL: curator CLI not built at $cli"
    rc=1
  elif [ ! -f "$db" ]; then
    echo "FATAL: brain database not found at $db"
    rc=1
  else
    "$node_bin" "$cli" secret-sweep --db "$db" --tenant "$tenant" "${args[@]}" --json \
      >"$out" 2>"$state/last-sweep.err"
    sweep_rc=$?
    # 0 = clean, 3 = findings; anything else means the sweep did not run properly.
    if [ "$sweep_rc" -ne 0 ] && [ "$sweep_rc" -ne 3 ]; then
      echo "FATAL: secret-sweep exited $sweep_rc (usage or I/O error, or a build without the subcommand)"
      head -c 400 "$state/last-sweep.err"
      echo
      rc=1
    else
      python3 - "$out" "$baseline" <<'PY' || rc=1
import json, sys
out, baseline = sys.argv[1], sys.argv[2]
d = json.load(open(out))
known = {l.split('#')[0].strip() for l in open(baseline) if l.split('#')[0].strip()}
findings = d.get('findings', [])
new = [f for f in findings if f['id'] not in known]
stale = sorted(known - {f['id'] for f in findings})
print(f"scanned {d.get('scanned')} memories; findings {len(findings)}; in baseline {len(findings)-len(new)}; NEW {len(new)}")
for f in new:
    print(f"  NEW: {f['id']} lifecycle={f['lifecycle']} category={f['category']} patterns={','.join(f['patterns'])}")
for i in stale:
    print(f"  note: baseline id {i} no longer matches (redacted or removed); delete it from the baseline")
if new:
    print("A memory in the governed brain matches a secret pattern and is not in the accepted baseline.")
    print("Next: confirm with `curator secret-sweep`, archive it out of search, redact it with the governed redact command, rotate the credential.")
    sys.exit(1)
PY
    fi
  fi
} >"$log" 2>&1

summary="$(grep -oE 'scanned [0-9]+ memories; findings [0-9]+; in baseline [0-9]+; NEW [0-9]+|FATAL[^(]*' "$log" | head -1)"
echo "$(date -u +%FT%TZ) rc=$rc $summary" >>"$history"

[ "$check_only" -eq 1 ] && cat "$log"
if [ "$rc" -ne 0 ]; then
  alert "bbb-secret-sweep (tenant $tenant): ${summary:-the sweep failed}; see $log"
fi
exit "$rc"
