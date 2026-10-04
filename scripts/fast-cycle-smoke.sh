#!/usr/bin/env bash
# Fast browser start/stop cycle harness (WMM-20261002-01).
# Reuses already-built images, provisions ONE runtime, cycles ONE profile
# N times via the public v1 API. Sanitized output only.
set -euo pipefail
[ "$(uname -s)" = Linux ] || { echo "BLOCKED: Linux only" >&2; exit 3; }
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
N="${1:-30}"
RT_IMAGE="${WEBMM_RT_IMAGE:?set WEBMM_RT_IMAGE}"
CP_IMAGE="${WEBMM_CP_IMAGE:?set WEBMM_CP_IMAGE}"
docker inspect webmm-control-plane >/dev/null 2>&1 && { echo "BLOCKED: singleton exists" >&2; exit 3; }
NS="fastcycle-$(date -u +%H%M%S)-$$"
WORK="$(mktemp -d /tmp/webmm-fastcycle-XXXXXX)"; chmod 700 "$WORK"
CATALOGUE="$WORK/catalogue"; POLICY="$WORK/policy"; SOCKDIR="$WORK/socket"
mkdir -p "$CATALOGUE/projects" "$POLICY" "$SOCKDIR"
chmod 755 "$WORK"; chmod 700 "$CATALOGUE" "$POLICY" "$SOCKDIR"
CP_CTR="webmm-control-plane"; CP_VOL="webmm-$NS-cp-db"; SOCK="$SOCKDIR/provisioner.sock"
A_CTR=""; PORT=""; PROV_PID=""
cleanup() {
  [ -n "$PROV_PID" ] && kill "$PROV_PID" 2>/dev/null || true
  docker rm -f "$CP_CTR" ${A_CTR:+"$A_CTR"} >/dev/null 2>&1 || true
  docker volume rm -f "$CP_VOL" >/dev/null 2>&1 || true
  # Per-user bridge networks are not removed by `docker rm` (see
  # automation-v1-docker-smoke.sh): remove this run's network explicitly.
  case "${A_CTR:-}" in webmm-runtime-*) docker network rm "webmm-net-${A_CTR#webmm-runtime-}" >/dev/null 2>&1 || true;; esac
  rm -rf "$WORK"
}
trap cleanup EXIT
ADMIN_PW="$(node -e "console.log(require('crypto').randomBytes(24).toString('hex'))")"
A_PW="$(node -e "console.log(require('crypto').randomBytes(20).toString('hex'))")"
PROV_TOKEN="$(node -e "console.log(require('crypto').randomBytes(24).toString('hex'))")"
AUTH_KEY="$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")"
PORT="$(node -e "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")"
export WEBMM_PROVISIONER_SOCKET="$SOCK" WEBMM_PROVISIONER_TOKEN="$PROV_TOKEN"
export WEBMM_RUNTIME_AUTH_KEY="$AUTH_KEY" WEBMM_RUNTIME_IMAGE="$RT_IMAGE"
export WEBMM_AUTOMATION_ROOT="$CATALOGUE" WEBMM_DOCKER_SOCKET="${DOCKER_SOCK:-/var/run/docker.sock}"
node "$REPO/scripts/webmm-provisioner.js" >/dev/null 2>&1 & PROV_PID="$!"
for _ in $(seq 1 50); do [ -S "$SOCK" ] && break; sleep .2; done
[ -S "$SOCK" ] || { echo "FAIL: no provisioner socket"; exit 1; }
chmod 0750 "$SOCKDIR"
chgrp "$(id -g)" "$SOCKDIR"
docker volume create "$CP_VOL" >/dev/null
docker run -d --name "$CP_CTR" --label webmm.component=control-plane --label webmm.managed-by=operator --label webmm.gateway-contract=v1 \
  --read-only --tmpfs /tmp --user 10001:10001 --group-add "$(id -g)" --cap-drop ALL --security-opt no-new-privileges:true \
  -v "$CP_VOL:/var/lib/webmm" -v "$CATALOGUE:/automation:ro" -v "$POLICY:/var/lib/webmm/policy" -v "$SOCKDIR:/run/webmm" \
  -p "127.0.0.1:$PORT:3101" -e WEBMM_CP_DB_PATH=/var/lib/webmm/control-plane.db -e MULTIMANAGER_DATA_DIR=/tmp/mm-data \
  -e WEBMM_CATALOGUE_ROOT=/automation -e WEBMM_CP_POLICY_PATH=/var/lib/webmm/policy/enabled-projects.txt \
  -e WEBMM_BOOTSTRAP_ADMIN_LOGIN=fc-admin -e WEBMM_BOOTSTRAP_ADMIN_PASSWORD="$ADMIN_PW" \
  -e WEBMM_PROVISIONER_TOKEN="$PROV_TOKEN" -e WEBMM_RUNTIME_AUTH_KEY="$AUTH_KEY" -e WEBMM_PROVISIONER_TIMEOUT_MS=60000 \
  -e "WEBMM_CP_PUBLIC_ORIGIN=http://127.0.0.1:$PORT" -e WEBMM_CP_DEV_MODE=true "$CP_IMAGE" >/dev/null
API="http://127.0.0.1:$PORT"
for _ in $(seq 1 120); do curl -sf "$API/health" >/dev/null 2>&1 && break; sleep .5; done
curl -sf "$API/health" | grep -q '"status":"ok"' || { echo "FAIL: control plane never healthy"; exit 1; }
echo "control plane healthy"
for _ in $(seq 1 120); do curl -sf "$API/health" >/dev/null 2>&1 && break; sleep .5; done
login() { curl -s -D "$WORK/$1.h" -o "$WORK/$1.json" -X POST "$API/api/v1/auth/login" -H 'Content-Type: application/json' -d "$(node -e "console.log(JSON.stringify({login:process.argv[1],password:process.argv[2]}))" "$1" "$2")" >/dev/null; grep -i '^set-cookie:' "$WORK/$1.h" | sed -n 's/.*webmm_session=\([^;]*\).*/\1/p' | head -n1; }
csrf() { node -e "console.log(JSON.parse(require('fs').readFileSync('$WORK/$1.json')).csrfToken)"; }
ADMIN_COOKIE="$(login fc-admin "$ADMIN_PW")"; ADMIN_CSRF="$(csrf fc-admin)"
# Control plane user bootstrap can race boot: retry creation a few times.
CREATE_CODE=""
for _ in $(seq 1 10); do
  CREATE_CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$API/api/v1/operator/users" -H "Cookie: webmm_session=$ADMIN_COOKIE" -H "X-CSRF-Token: $ADMIN_CSRF" -H 'Content-Type: application/json' -d "$(node -e "console.log(JSON.stringify({action:'create',login:'fc-a',password:process.argv[1],role:'user'}))" "$A_PW")")"
  [ "$CREATE_CODE" = 201 ] && break
  [ "$CREATE_CODE" = 409 ] && break
  sleep 3
done
echo "create-user: $CREATE_CODE"
[ "$CREATE_CODE" = 201 ] || [ "$CREATE_CODE" = 409 ] || { echo "FAIL: user creation failed"; exit 1; }
A_COOKIE="$(login fc-a "$A_PW")"; A_CSRF="$(csrf fc-a)"
post() { curl -s --max-time 120 -H "Cookie: webmm_session=$1" -H "X-CSRF-Token: $2" -H 'Content-Type: application/json' -X POST "$API$3" -d "${4:-'{}'}"; }
get() { curl -s --max-time 30 -H "Cookie: webmm_session=$1" "$API$2"; }
echo "provisioning runtime..."
ENSURE_RAW=""; ENSURE_CODE="RETRY"
# Control plane can report /health OK before user/provisioner subsystems
# finish initializing: retry ensure, it is idempotent by design.
for _ in $(seq 1 6); do
  ENSURE_RAW="$(post "$A_COOKIE" "$A_CSRF" /api/v1/runtime/ensure)"
  ENSURE_CODE="$(printf '%s' "$ENSURE_RAW" | node -e "try{const d=JSON.parse(require('fs').readFileSync(0));console.log(d.error?('ERR:'+d.error.code):('STATE:'+(d.state||'?')))}catch{console.log('PARSE')}")"
  echo "ensure: $ENSURE_CODE"
  case "$ENSURE_CODE" in STATE:starting|STATE:running) break;; *) sleep 10;; esac
done
printf 'ensure_raw: %s\n' "$ENSURE_RAW" | head -c 500; echo
[ "$ENSURE_CODE" = STATE:starting ] || [ "$ENSURE_CODE" = STATE:running ] || { echo "FAIL: ensure failed"; exit 1; }
for _ in $(seq 1 30); do
  ST="$(get "$A_COOKIE" /api/v1/runtime | tr -d '[:space:]')"; H="$(get "$A_COOKIE" /api/v1/runtime/health | tr -d '[:space:]')"
  [ "$ST" = '{"state":"running"}' ] && [ "$H" = '{"status":"ok"}' ] && break; sleep 2
done
A_CTR="$(docker ps --format '{{.Names}}' | grep '^webmm-runtime-' | head -n 1)"
PID="$(post "$A_COOKIE" "$A_CSRF" /api/v1/profiles '{"name":"cycle","platform":"linux","timezone":"UTC"}' | node -e "try{console.log(JSON.parse(require('fs').readFileSync(0)).id)}catch{console.log('')}")"
[ -n "$PID" ] || { echo "FAIL: no profile"; exit 1; }
echo "cycling profile $PID $N times on $A_CTR"
PASS=0; FAIL=0
for i in $(seq 1 "$N"); do
  S="$(post "$A_COOKIE" "$A_CSRF" "/api/v1/profiles/$PID/browser/start" '{}' | node -e "try{const d=JSON.parse(require('fs').readFileSync(0));console.log(d.error?('ERR:'+(d.error.code||'?')):'OK')}catch{console.log('PARSE')}")"
  if [ "$S" = OK ]; then
    post "$A_COOKIE" "$A_CSRF" "/api/v1/profiles/$PID/browser/stop" '{}' >/dev/null
    PASS=$((PASS+1)); echo "cycle $i: OK"
  else
    FAIL=$((FAIL+1)); echo "cycle $i: FAIL($S)"
    [ "$FAIL" -ge 3 ] && { echo "3 consecutive failures — stopping"; break; }
  fi
done
echo "RESULT: $PASS ok, $FAIL failed"
CTR="$A_CTR" docker exec "$A_CTR" sh -c 'cat /sys/fs/cgroup/pids.current 2>/dev/null; ps -eo stat= 2>/dev/null | grep -c Z; ls /tmp/.X11-unix 2>/dev/null | wc -l' 2>/dev/null || true
[ "$FAIL" = 0 ]
