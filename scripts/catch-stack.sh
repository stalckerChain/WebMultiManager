#!/usr/bin/env bash
# Catch-the-crash harness (WMM-20261002-01): fresh stack, ONE healthy single
# start as control, then straight to the deterministic multi failure.
# Stops at the catch point with the runtime container ALIVE for live forensics.
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RT_IMAGE="${WEBMM_RT_IMAGE:?set WEBMM_RT_IMAGE}"
CP_IMAGE="${WEBMM_CP_IMAGE:?set WEBMM_CP_IMAGE}"
docker inspect webmm-control-plane >/dev/null 2>&1 && { echo "BLOCKED: singleton exists" >&2; exit 3; }
NS="catch-$(date -u +%H%M%S)-$$"
WORK="$(mktemp -d /tmp/webmm-catch-XXXXXX)"; chmod 700 "$WORK"
HOST_ROOT="$WORK/hostroot"
mkdir -p "$HOST_ROOT/automation/projects" "$HOST_ROOT/control-plane/policy" "$WORK/socket" "$HOST_ROOT/control-plane"
chmod 755 "$WORK"; chmod 700 "$HOST_ROOT/automation" "$HOST_ROOT/control-plane/policy" "$WORK/socket" "$HOST_ROOT/control-plane"
chmod 777 "$HOST_ROOT/control-plane"
CP_CTR="webmm-control-plane"; CP_DATA="$HOST_ROOT/control-plane"; SOCK="$WORK/socket/provisioner.sock"
# NOTE: no trap-cleanup here on purpose — on FAIL the stack stays alive
# for forensics. Clean manually: docker rm -f webmm-control-plane webmm-runtime-* ; rm -rf $WORK
ADMIN_PW="$(node -e "console.log(require('crypto').randomBytes(24).toString('hex'))")"
A_PW="$(node -e "console.log(require('crypto').randomBytes(20).toString('hex'))")"
PROV_TOKEN="$(node -e "console.log(require('crypto').randomBytes(24).toString('hex'))")"
AUTH_KEY="$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")"
PORT="$(node -e "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")"
export WEBMM_PROVISIONER_SOCKET="$SOCK" WEBMM_PROVISIONER_TOKEN="$PROV_TOKEN"
export WEBMM_RUNTIME_AUTH_KEY="$AUTH_KEY" WEBMM_RUNTIME_IMAGE="$RT_IMAGE"
export WEBMM_HOST_ROOT="$HOST_ROOT" WEBMM_DOCKER_SOCKET="${DOCKER_SOCK:-/var/run/docker.sock}"
unset WEBMM_AUTOMATION_ROOT
echo "WORK=$WORK"
node "$REPO/scripts/webmm-provisioner.js" > "$WORK/prov.log" 2>&1 &
echo $! > "$WORK/prov.pid"
for _ in $(seq 1 50); do [ -S "$SOCK" ] && break; sleep .2; done
chmod 0750 "$WORK/socket"; chgrp "$(id -g)" "$WORK/socket"
docker run -d --name "$CP_CTR" --label webmm.component=control-plane --label webmm.managed-by=operator --label webmm.gateway-contract=v1 \
  --read-only --tmpfs /tmp --user 10001:10001 --group-add "$(id -g)" --cap-drop ALL --security-opt no-new-privileges:true \
  -v "$CP_DATA:/var/lib/webmm" -v "$HOST_ROOT/automation:/automation:ro" -v "$WORK/socket:/run/webmm" \
  -p "127.0.0.1:$PORT:3101" -e WEBMM_CP_DB_PATH=/var/lib/webmm/control-plane.db -e MULTIMANAGER_DATA_DIR=/tmp/mm-data \
  -e WEBMM_CATALOGUE_ROOT=/automation -e WEBMM_CP_POLICY_PATH=/var/lib/webmm/policy/enabled-projects.txt \
  -e WEBMM_BOOTSTRAP_ADMIN_LOGIN=ct-admin -e WEBMM_BOOTSTRAP_ADMIN_PASSWORD="$ADMIN_PW" \
  -e WEBMM_PROVISIONER_TOKEN="$PROV_TOKEN" -e WEBMM_RUNTIME_AUTH_KEY="$AUTH_KEY" -e WEBMM_PROVISIONER_TIMEOUT_MS=60000 \
  -e "WEBMM_CP_PUBLIC_ORIGIN=http://127.0.0.1:$PORT" -e WEBMM_CP_DEV_MODE=true "$CP_IMAGE" >/dev/null
API="http://127.0.0.1:$PORT"
echo "PORT=$PORT" > "$WORK/port"
for _ in $(seq 1 120); do curl -sf "$API/health" >/dev/null 2>&1 && break; sleep .5; done
login() { curl -s -D "$WORK/$1.h" -o "$WORK/$1.json" -X POST "$API/api/v1/auth/login" -H 'Content-Type: application/json' -d "$(node -e "console.log(JSON.stringify({login:process.argv[1],password:process.argv[2]}))" "$1" "$2")" >/dev/null; grep -i '^set-cookie:' "$WORK/$1.h" | sed -n 's/.*webmm_session=\([^;]*\).*/\1/p' | head -n1; }
cookie() { grep -i '^set-cookie:' "$WORK/$1.h" | sed -n 's/.*webmm_session=\([^;]*\).*/\1/p' | head -n1; }
csrf() { node -e "console.log(JSON.parse(require('fs').readFileSync('$WORK/$1.json')).csrfToken)"; }
post() { curl -s --max-time 120 -H "Cookie: webmm_session=$1" -H "X-CSRF-Token: $2" -H 'Content-Type: application/json' -X POST "$API$3" -d "${4:-'{}'}"; }
get() { curl -s --max-time 30 -H "Cookie: webmm_session=$1" "$API$2"; }
login ct-admin "$ADMIN_PW" >/dev/null; ADMIN_COOKIE="$(cookie ct-admin)"; ADMIN_CSRF="$(csrf ct-admin)"
for _ in $(seq 1 10); do
  CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$API/api/v1/operator/users" -H "Cookie: webmm_session=$ADMIN_COOKIE" -H "X-CSRF-Token: $ADMIN_CSRF" -H 'Content-Type: application/json' -d "$(node -e "console.log(JSON.stringify({action:'create',login:'ct-a',password:process.argv[1],role:'user'}))" "$A_PW")")"
  { [ "$CODE" = 201 ] || [ "$CODE" = 409 ]; } && break; sleep 3
done
login ct-a "$A_PW" >/dev/null; A_COOKIE="$(cookie ct-a)"; A_CSRF="$(csrf ct-a)"
for _ in $(seq 1 6); do
  ENSURE="$(post "$A_COOKIE" "$A_CSRF" /api/v1/runtime/ensure)"
  echo "$ENSURE" | grep -q '"state":"running"\|"state":"starting"' && break; sleep 10
done
for _ in $(seq 1 30); do
  ST="$(get "$A_COOKIE" /api/v1/runtime | tr -d '[:space:]')"; H="$(get "$A_COOKIE" /api/v1/runtime/health | tr -d '[:space:]')"
  [ "$ST" = '{"state":"running"}' ] && [ "$H" = '{"status":"ok"}' ] && break; sleep 5
done
echo "STACK_READY port=$PORT work=$WORK"
