#!/usr/bin/env bash
# bbb-brain-api-health.sh — page when the team brain API is down or its auth gate is off.
#
# WHY (bead bd_000-projects-gy905.5, 2026-12-11)
# teamkb-brain-api is a long-running service, not a scheduled job, so the liveness sweep's
# "how old is the last heartbeat" rows cannot watch it. Until this check, a crashed API (or a
# release that came up without its bearer gate) was noticed only when a teammate's search failed.
# This probe turns the service into a scheduled check: it runs every 15 min, its own run writes
# the heartbeat the sweep ages (row bbb-brain-api-health, 45 min), and a failure pages.
#
# WHAT IT CHECKS (the same three facts the deploy smoke in deploy-brain-api.sh checks)
#   1. the systemd user unit is active
#   2. GET  /api/health answers 200
#   3. an UNAUTHENTICATED POST /api/search answers 401 — anything else means the bearer gate is
#      off (a 200 here is a security outage, not an availability one)
# It never sends a token, so it cannot leak one and needs no secret.
#
# BEHAVIOR
#   exit 0  → silent (audit line in history.log only); if the last run was down, one recovery page
#   exit 1  → arm_fail_trap → Buzz sys-automation (severity high) with the log tail
#   It does NOT restart the service: deploy-brain-api.sh owns releases and rollback.
#   The last log line carries the outage start and a 6-hour reminder count, so the alert floor's
#   permanent exact-repeat suppression cannot swallow a later outage (same lesson as
#   bbb-embedder-health.sh, bead compile-then-govern-39z.25).
#
# USAGE
#   bbb-brain-api-health.sh               # normal run (arms the failure trap)
#   bbb-brain-api-health.sh --check-only  # print the verdict + exit code, never alert (testing)
# Env overrides (testing): BBB_API_URL, BBB_API_UNIT, BBB_API_STATE_DIR, BBB_API_REPAGE_SECS
set -uo pipefail
export PATH="${BBB_API_PATH_PREFIX:+$BBB_API_PATH_PREFIX:}$HOME/bin:/usr/local/bin:/usr/bin:/bin"

UNIT="${BBB_API_UNIT:-teamkb-brain-api}"
STATE_DIR="${BBB_API_STATE_DIR:-$HOME/.local/state/bbb-brain-api-health}"
LOG="$STATE_DIR/last-run.log"
HISTORY="$STATE_DIR/history.log"
DOWN_SINCE="$STATE_DIR/down-since"
REPAGE_SECS="${BBB_API_REPAGE_SECS:-21600}"
mkdir -p "$STATE_DIR"

CHECK_ONLY=0
[ "${1:-}" = "--check-only" ] && CHECK_ONLY=1

problems=()
note() { problems+=("$1"); }

# Resolve the base URL from the live unit's own Environment (no hardcoded IP), as the deploy does.
api_base() {
  local envs host port
  envs="$(systemctl --user show "$UNIT" --property=Environment --value 2>/dev/null || true)"
  host="$(printf '%s' "$envs" | tr ' ' '\n' | sed -n 's/^TEAMKB_API_HOST=//p' | head -1)"
  port="$(printf '%s' "$envs" | tr ' ' '\n' | sed -n 's/^TEAMKB_API_PORT=//p' | head -1)"
  [ -n "$port" ] || port="3847"
  [ -n "$host" ] || return 1
  printf 'http://%s:%s' "$host" "$port"
}

# 1. unit active
state=$(systemctl --user is-active "$UNIT" 2>/dev/null || true)
[ "$state" = "active" ] || note "systemd user unit $UNIT is '${state:-unknown}', not active"

BASE="${BBB_API_URL:-$(api_base || true)}"
if [ -z "$BASE" ]; then
  note "cannot resolve the API address: $UNIT has no TEAMKB_API_HOST in its Environment"
else
  # 2. health
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 10 "$BASE/api/health" 2>/dev/null || true)
  [ "$code" = "200" ] || note "GET $BASE/api/health answered ${code:-nothing} (expected 200)"
  # 3. auth gate
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 10 -X POST "$BASE/api/search" \
    -H 'content-type: application/json' -d '{"query":"health-probe"}' 2>/dev/null || true)
  case "$code" in
    401) : ;;
    2??) note "AUTH GATE OFF: unauthenticated POST $BASE/api/search answered $code (expected 401) — stop the unit or roll back now" ;;
    *)   note "unauthenticated POST $BASE/api/search answered ${code:-nothing} (expected 401)" ;;
  esac
fi

now=$(date +%s)
since=$(cat "$DOWN_SINCE" 2>/dev/null || true)
case "$since" in ''|*[!0-9]*) since=$now ;; esac

{
  echo "=== bbb-brain-api-health $(date -u +%FT%TZ) ==="
  if [ ${#problems[@]} -eq 0 ]; then
    echo "OK: $UNIT active, /api/health 200, unauthenticated /api/search 401 ($BASE)"
  else
    echo "TEAM BRAIN API IS DOWN OR UNSAFE — teammates' brain_search/brain_capture are failing or ungated."
    for p in "${problems[@]}"; do echo "  - $p"; done
    echo "Redeploy or roll back: scripts/deploy-brain-api.sh (registrar); logs: journalctl --user -u $UNIT"
    # Last line on purpose: the alert floor gets the log tail, and this line makes each outage and
    # each 6-hour reminder a different message.
    echo "Down since $(date -u -d "@$since" +%FT%TZ) ($(( (now - since) / 3600 ))h); reminder $(( (now - since) / REPAGE_SECS ))."
  fi
} > "$LOG" 2>&1

rc=0; [ ${#problems[@]} -eq 0 ] || rc=1
echo "$(date -u +%FT%TZ) rc=$rc problems=${#problems[@]}" >> "$HISTORY"

if [ "$CHECK_ONLY" -eq 1 ]; then cat "$LOG"; exit "$rc"; fi

# shellcheck source=/dev/null
source "$HOME/bin/lib/intent-runtime.sh"
if [ "$rc" -eq 0 ]; then
  if [ -f "$DOWN_SINCE" ]; then
    rm -f "$DOWN_SINCE"
    buzz_post "bbb-brain-api-health: the team brain API is back (down since $(date -u -d "@$since" +%FT%TZ), $(( (now - since) / 60 )) min)." sys-automation high
  fi
else
  [ -f "$DOWN_SINCE" ] || echo "$since" > "$DOWN_SINCE"
fi
arm_fail_trap "bbb-brain-api-health" "$LOG"
exit "$rc"
