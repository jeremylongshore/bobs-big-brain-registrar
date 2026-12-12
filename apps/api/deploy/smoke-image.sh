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
#   2. GET  /api/health              -> 200, no token
#   3. POST /api/search, no token    -> 401
#   4. POST /api/search, wrong token -> 401
#   5. GET  /api/auth/whoami, token  -> 200 and the expected actor
#   6. POST /api/search, token       -> 200 with a hits array
#   7. the process runs as a non-root user
#   8. Docker's own health check reports "healthy"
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

# A scratch secret, hashed the way README.md documents, written into the empty
# volume as tokens.json. The plaintext never touches the host disk.
SECRET="$(docker run --rm --entrypoint node "$IMAGE" \
  -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))")"
HASH="$(printf '%s' "$SECRET" | docker run --rm -i --entrypoint node "$IMAGE" \
  --input-type=module -e '
import { hashToken } from "/app/dist/auth/token-registry.js";
let secret = "";
for await (const chunk of process.stdin) secret += chunk;
process.stdout.write(hashToken(secret.trim()));')"
[[ "$HASH" == scrypt\$* ]] || fail "token hashing did not return a scrypt hash"

docker volume create "$VOLUME" >/dev/null
printf '[{"token":"%s","actor":"%s","role":"admin","owner":true,"tenants":["%s"]}]\n' \
  "$HASH" "$ACTOR" "$TENANT" |
  docker run --rm -i -v "$VOLUME:/var/lib/brain" --entrypoint sh "$IMAGE" \
    -c 'umask 077 && cat > /var/lib/brain/tokens.json'
say "empty volume $VOLUME created; tokens.json holds one hashed admin token"

docker run -d --name "$NAME" "${HARDENING[@]}" \
  -e "TEAMKB_TENANT_ID=$TENANT" \
  -e "TEAMKB_API_PORT=$CPORT" \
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
say "GET /api/health (no token) -> 200  $(curl -s --max-time 10 "$BASE/api/health")"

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

say "PASS — $IMAGE"
