#!/usr/bin/env bash
# smoke-image.sh — prove a brain API image starts and enforces its auth gate.
#
# Usage: apps/api/deploy/smoke-image.sh <image>
#
# Runs the image against a NEW, EMPTY data volume and a freshly made tokens
# file, with the same restrictions compose.yaml applies (read-only root
# filesystem, no capabilities, no new privileges), and checks:
#
#   1. without TEAMKB_TENANT_ID the container refuses to start (exit 78)
#      and brain-admin init mints the first token into the empty volume
#   2. GET  /api/health              -> 200, no token, reporting a release version
#   3. POST /api/search, no token    -> 401
#   4. POST /api/search, wrong token -> 401
#   5. GET  /api/auth/whoami, token  -> 200 and the expected actor
#   6. POST /api/search, token       -> 200 with a hits array
#   7. the process runs as a non-root user
#   8. Docker's own health check reports "healthy"
#   9. the image's owned qmd runtime was selected (cited search on)
#  10. a capture promoted through the API is found with a qmd:// citation
#  11. a capture approved with brain-admin (outside the API) is found with a
#      qmd:// citation once the API's stale-index check re-indexes
#
# The port is published on 127.0.0.1 only, on a free port chosen by Docker.
# Everything it creates (one container, one volume) is removed on exit.
#
# Environment:
#   SMOKE_PREFIX          name prefix for the container and volume
#                         (default: brain-api-smoke)
#   SMOKE_CONTAINER_PORT  port the API listens on inside the container
#                         (default: 3847, the image default)
#   SMOKE_TIMEOUT         seconds to wait for start and for "healthy"
#                         (default: 90)
set -euo pipefail

IMAGE="${1:-}"
if [[ -z "$IMAGE" ]]; then
  echo "usage: $0 <image>" >&2
  exit 2
fi

PREFIX="${SMOKE_PREFIX:-brain-api-smoke}"
CPORT="${SMOKE_CONTAINER_PORT:-3847}"
TIMEOUT="${SMOKE_TIMEOUT:-90}"
NAME="${PREFIX}-$$"
VOLUME="${NAME}-data"
TENANT="smoke-tenant"
ACTOR="smoke-admin"
# Short stale-index interval so check 11 does not wait the image default (60 s).
REFRESH="${SMOKE_REFRESH_SECONDS:-10}"

for tool in docker curl; do
  command -v "$tool" >/dev/null 2>&1 || {
    echo "smoke: $tool not found on PATH" >&2
    exit 2
  }
done

say() { printf 'smoke: %s\n' "$*"; }
fail() {
  printf 'smoke: FAIL — %s\n' "$*" >&2
  if docker inspect "$NAME" >/dev/null 2>&1; then
    echo '--- container log (last 40 lines) ---' >&2
    docker logs --tail 40 "$NAME" >&2 2>&1 || true
  fi
  exit 1
}
cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker volume rm "$VOLUME" >/dev/null 2>&1 || true
}
trap cleanup EXIT

# The restrictions compose.yaml applies, so the smoke proves they are workable.
HARDENING=(--read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges)

# 1. No tenant -> the start wrapper must refuse (exit 78), not fall back.
set +e
docker run --rm "${HARDENING[@]}" "$IMAGE" >/dev/null 2>&1
rc=$?
set -e
[[ "$rc" -eq 78 ]] || fail "expected exit 78 without TEAMKB_TENANT_ID, got $rc"
say "no tenant -> refused to start (exit 78)"

# The first token is minted the way README.md documents: brain-admin init inside
# the image, against the new empty volume. Its plaintext goes only to this
# script's memory; the volume holds the scrypt hash.
docker volume create "$VOLUME" >/dev/null
SECRET="$(docker run --rm "${HARDENING[@]}" -v "$VOLUME:/var/lib/brain" \
  -e "TEAMKB_TENANT_ID=$TENANT" "$IMAGE" \
  node dist/admin/main.js init --tenant "$TENANT" --actor "$ACTOR" 2>/dev/null)"
[[ "$SECRET" =~ ^[0-9a-f]{64}$ ]] || fail "brain-admin init did not print a new secret"
stored="$(docker run --rm -v "$VOLUME:/var/lib/brain" --entrypoint sh "$IMAGE" \
  -c 'stat -c %a /var/lib/brain/tokens.json && cat /var/lib/brain/tokens.json')"
[[ "$stored" == 600* && "$stored" == *'"token": "scrypt$'* && "$stored" != *"$SECRET"* ]] ||
  fail "tokens.json is not mode 600 with only a scrypt hash"
say "brain-admin init minted the first token into empty volume $VOLUME (hash only, mode 600)"

docker run -d --name "$NAME" "${HARDENING[@]}" \
  -e "TEAMKB_TENANT_ID=$TENANT" \
  -e "TEAMKB_API_PORT=$CPORT" \
  -e "TEAMKB_INDEX_REFRESH_INTERVAL_SECONDS=$REFRESH" \
  -p "127.0.0.1::$CPORT" \
  -v "$VOLUME:/var/lib/brain" \
  "$IMAGE" >/dev/null

HOSTPORT="$(docker port "$NAME" "$CPORT/tcp" | sed -n 's/^127\.0\.0\.1:\([0-9][0-9]*\)$/\1/p' | head -1)"
[[ -n "$HOSTPORT" ]] || fail "container port is not published on 127.0.0.1"
BASE="http://127.0.0.1:$HOSTPORT"
say "container $NAME started; published on $BASE only"

code() { curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$@" || true; }

# 2. Health, no token.
deadline=$((SECONDS + TIMEOUT))
until [[ "$(code "$BASE/api/health")" == 200 ]]; do
  [[ "$(docker inspect -f '{{.State.Running}}' "$NAME" 2>/dev/null)" == true ]] ||
    fail "container exited before it answered /api/health"
  ((SECONDS < deadline)) || fail "/api/health did not answer 200 within ${TIMEOUT}s"
  sleep 1
done
health="$(curl -s --max-time 10 "$BASE/api/health")"
say "GET /api/health (no token) -> 200  $health"
# The image must report its release (stamped into BUILD_VERSION by the build).
reported="$(printf '%s' "$health" | grep -o '"version":"[^"]*"' | cut -d'"' -f4)"
[[ "$reported" =~ ^[0-9]+\.[0-9]+\.[0-9]+ ]] || fail "/api/health reports version '${reported}', not a release version"
say "health reports release version $reported"

# What the server said at start: which search mode it chose and what it loaded.
docker logs "$NAME" 2>&1 | grep -F '[teamkb-api]' | sed 's/^/smoke:   log: /' || true

SEARCH_BODY='{"query":"smoke","pagination":{"page":1,"pageSize":3}}'

# 3. No token.
got="$(code -X POST "$BASE/api/search" -H 'content-type: application/json' -d "$SEARCH_BODY")"
[[ "$got" == 401 ]] || fail "POST /api/search without a token returned $got, expected 401"
say "POST /api/search (no token) -> 401"

# 4. Wrong token.
got="$(code -X POST "$BASE/api/search" -H 'content-type: application/json' \
  -H 'Authorization: Bearer not-the-token' -d "$SEARCH_BODY")"
[[ "$got" == 401 ]] || fail "POST /api/search with a wrong token returned $got, expected 401"
say "POST /api/search (wrong token) -> 401"

# 5. The scratch token resolves to its identity.
who="$(curl -s --max-time 10 -H "Authorization: Bearer $SECRET" "$BASE/api/auth/whoami")"
[[ "$who" == *"\"actor\":\"$ACTOR\""* && "$who" == *'"role":"admin"'* ]] ||
  fail "GET /api/auth/whoami did not return the scratch identity: $who"
say "GET /api/auth/whoami (token) -> 200  $who"

# 6. An authenticated search answers (an empty brain has no hits).
out="$(curl -s --max-time 30 -w '\n%{http_code}' -X POST "$BASE/api/search" \
  -H 'content-type: application/json' -H "Authorization: Bearer $SECRET" -d "$SEARCH_BODY")"
[[ "${out##*$'\n'}" == 200 && "$out" == *'"hits":['* ]] ||
  fail "authenticated POST /api/search did not return 200 with hits: $out"
say "POST /api/search (token) -> 200  ${out%$'\n'*}"

# 7. Not root.
uid="$(docker exec "$NAME" id -u)"
[[ "$uid" != 0 ]] || fail "the API process runs as root"
say "process uid inside the container: $uid"

# 8. Docker's health check (the image HEALTHCHECK) reports healthy.
deadline=$((SECONDS + TIMEOUT))
until [[ "$(docker inspect -f '{{.State.Health.Status}}' "$NAME")" == healthy ]]; do
  ((SECONDS < deadline)) ||
    fail "health status is '$(docker inspect -f '{{.State.Health.Status}}' "$NAME")' after ${TIMEOUT}s"
  sleep 2
done
say "docker health status: healthy"

# 9. The image's owned qmd runtime is selected, so search is cited.
docker logs "$NAME" 2>&1 | grep -qF 'qmd wired — cited search enabled' ||
  fail "the API did not wire the image's qmd runtime (no 'qmd wired' line)"
say "qmd wired from the image's owned runtime"

# Capture one candidate through the API; prints its id. The server, not this
# body, owns author, trust level and tenant.
capture() {
  local id now body got
  id="$(cat /proc/sys/kernel/random/uuid)"
  now="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
  body="$(printf '{"id":"%s","status":"inbox","source":"claude_session","content":"%s","title":"%s","category":"convention","trustLevel":"medium","author":{"type":"human","id":"%s"},"tenantId":"%s","metadata":{"filePaths":[],"tags":[]},"prePolicyFlags":{"potentialSecret":false,"lowConfidence":false,"duplicateSuspect":false},"capturedAt":"%s"}' \
    "$id" "$1" "$2" "$ACTOR" "$TENANT" "$now")"
  got="$(code -X POST "$BASE/api/candidates" -H 'content-type: application/json' \
    -H "Authorization: Bearer $SECRET" -d "$body")"
  [[ "$got" == 201 ]] || fail "POST /api/candidates returned $got, expected 201"
  printf '%s' "$id"
}
# Wait until a search for $1 returns a qmd:// citation, or fail after $2 seconds.
cited() {
  local out deadline=$((SECONDS + $2))
  while :; do
    out="$(curl -s --max-time 30 -X POST "$BASE/api/search" -H 'content-type: application/json' \
      -H "Authorization: Bearer $SECRET" \
      -d "{\"query\":\"$1\",\"pagination\":{\"page\":1,\"pageSize\":5}}")"
    [[ "$out" == *'qmd://'* ]] && return 0
    ((SECONDS < deadline)) || fail "no qmd:// citation for '$1' within $2 s: $out"
    sleep 2
  done
}

# 10. Promote through the API: the route answers only after it has re-indexed
# (export + qmd + native + dense), which takes seconds, and longer if the
# startup refresh is still running, so this call gets a longer limit than code().
id="$(capture 'The harbor ferry leaves at seven on weekdays.' 'Harbor ferry schedule')"
got="$(curl -s -o /dev/null -w '%{http_code}' --max-time 120 \
  -X POST "$BASE/api/candidates/$id/promote?tenantId=$TENANT" \
  -H "Authorization: Bearer $SECRET" || true)"
[[ "$got" == 200 ]] || fail "promote through the API returned $got, expected 200"
cited harbor 30
say "API promotion -> searchable with a qmd:// citation"

# 11. Approve outside the API (brain-admin): only the stale-index check can
# pick this up.
id="$(capture 'Lighthouse keepers log the lamp hours every night.' 'Lighthouse lamp log')"
docker exec "$NAME" node dist/admin/main.js candidates approve \
  --id "$id" --actor "$ACTOR" --reason 'image smoke' --tenant "$TENANT" >/dev/null ||
  fail "brain-admin candidates approve failed"
cited lighthouse $((REFRESH * 4 + 30))
say "brain-admin approval -> searchable with a qmd:// citation (stale-index check)"

say "PASS — $IMAGE"
