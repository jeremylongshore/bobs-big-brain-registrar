#!/usr/bin/env bash
# bbb-hold-expire.sh — close governed holds past their expiry, unpromoted.
#
# Runs `curator holds expire`: a hold past its expiry is closed as rejected with
# a hold_resolved/expired receipt. A hold with release advice closes only after
# the hold notifier (examples/bbb-hold-expiry.*) has recorded a completed final
# attempt; until then the curator reports escalation_required (exit 3) and the
# hold stays quarantined. Nothing is ever promoted.
#
# Settings (environment; systemd: examples/hold-expire.env.example):
#   TEAMKB_TENANT_ID     required — the tenant whose holds are swept; there is
#                        no built-in default
#   TEAMKB_DB_PATH       default $TEAMKB_BASE_PATH/teamkb.db (base ~/.teamkb)
#   BBB_REGISTRAR_ROOT   default: the checkout this script sits in; its
#                        apps/curator/dist must be built
#   BBB_HOLD_EXPIRE_LOG  default ~/.local/state/brain-hold-notify/expire-sweep.log
#   BBB_NODE_BIN         default: node on PATH
#   TEAMKB_ALERT_CMD     optional; called as `<cmd> high brain-ops <text>` when
#                        the sweep cannot run or fails (contract: umbrella
#                        000-docs/042). Unset: the failure is logged and the exit
#                        code reports it.
#
# Exit: 0 swept, nothing to sweep, or deferred (curator 3); 2 configuration
# missing; otherwise the curator's own exit code.
set -uo pipefail
umask 077
export PATH="/usr/local/bin:/usr/bin:/bin:${PATH:-}"

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="${BBB_REGISTRAR_ROOT:-$(dirname "$here")}"
tenant="${TEAMKB_TENANT_ID:-}"
db="${TEAMKB_DB_PATH:-${TEAMKB_BASE_PATH:-$HOME/.teamkb}/teamkb.db}"
log="${BBB_HOLD_EXPIRE_LOG:-$HOME/.local/state/brain-hold-notify/expire-sweep.log}"
node_bin="${BBB_NODE_BIN:-node}"
cli="$root/apps/curator/dist/main.js"

alert() {
  [ -n "${TEAMKB_ALERT_CMD:-}" ] || return 0
  "$TEAMKB_ALERT_CMD" high brain-ops "$1" >/dev/null 2>&1 ||
    echo "bbb-hold-expire: TEAMKB_ALERT_CMD did not accept the alert" >&2
}
refuse() {
  echo "bbb-hold-expire: $1" >&2
  alert "bbb-hold-expire cannot run: $1"
  exit 2
}

[ -n "$tenant" ] || refuse "TEAMKB_TENANT_ID is not set (there is no default tenant)"
[ -f "$cli" ] || refuse "curator CLI not built at $cli"
[ -f "$db" ] || refuse "brain database not found at $db"
mkdir -p "$(dirname "$log")" || refuse "cannot create the log directory for $log"

rc=0
out="$("$node_bin" "$cli" holds expire --db "$db" --tenant "$tenant" --json 2>&1)" || rc=$?
printf '%s rc=%s %s\n' "$(date -u +%FT%TZ)" "$rc" "$out" >>"$log"
case "$rc" in
  0 | 3) exit 0 ;; # 3: a hold waits for its final escalation attempt
  *)
    echo "bbb-hold-expire: rc=$rc $out" >&2
    alert "bbb-hold-expire: the hold expiry sweep failed (exit $rc) for tenant $tenant; see $log"
    exit "$rc"
    ;;
esac
