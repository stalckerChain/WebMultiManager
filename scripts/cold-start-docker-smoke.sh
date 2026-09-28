#!/usr/bin/env bash
# Cold-start fresh-image Docker verification (WMM-20260930-02 §4.3).
#
# Linux Docker-host proof that the FIRST CloakBrowser launch of a valid newly
# created profile succeeds in a fresh user-runtime image, and that a forced
# launch failure leaves no active lease, orphan child or stale durable
# instance. Uses the production control-plane -> user-runtime path with the
# safe browser/profile API only. Prints sanitized PASS/FAIL evidence and one
# aggregate result; exits nonzero on failure.
#
# The harness never warms the browser first, never restarts Docker, never
# prunes, and removes only resources named by this invocation.
set -euo pipefail

BLOCKED=3
blocked() { echo "BLOCKED: $1" >&2; exit "$BLOCKED"; }
[ "$(uname -s)" = Linux ] || blocked "Linux Docker host required"
command -v docker >/dev/null 2>&1 || blocked "Linux Docker host required (docker CLI absent)"
docker info >/dev/null 2>&1 || blocked "Linux Docker host required (daemon unavailable)"
command -v node >/dev/null 2>&1 || blocked "node required"
command -v curl >/dev/null 2>&1 || blocked "curl required"

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
docker inspect webmm-control-plane >/dev/null 2>&1 && blocked "control-plane singleton already exists; refusing to disturb it"
NS="cold-start-$(date -u +%Y%m%d-%H%M%S)-$$"
WORK="$(mktemp -d /tmp/webmm-cold-start-XXXXXX)"
chmod 700 "$WORK"
CATALOGUE="$WORK/catalogue"
POLICY="$WORK/policy"
SOCKDIR="$WORK/socket"
mkdir -p "$CATALOGUE/projects" "$POLICY" "$SOCKDIR"
chmod 755 "$WORK"; chmod 700 "$CATALOGUE" "$POLICY" "$SOCKDIR"
REPORT_DIR="$REPO/.smoke-reports"; mkdir -p "$REPORT_DIR"
REPORT="$REPORT_DIR/cold-start-$NS.log"
CP_IMAGE="webmm/control-plane:$NS"
RT_IMAGE="webmm/user-runtime:$NS"
CP_CTR="webmm-control-plane"
CP_VOL="webmm-$NS-cp-db"
SOCK="$SOCKDIR/provisioner.sock"
CP_PID=""; PROV_PID=""; PORT=""; A_CTR=""
PASS=0; FAIL=0
pass() { PASS=$((PASS + 1)); printf 'PASS: %s\n' "$1" | tee -a "$REPORT"; }
fail() { FAIL=$((FAIL + 1)); printf 'FAIL: %s\n' "$1" | tee -a "$REPORT"; }
log() { printf '%s\n' "$1" >> "$REPORT"; }
randhex() { node -e "console.log(require('crypto').randomBytes($1).toString('hex'))"; }

cleanup() {
  [ "${WEBMM_SMOKE_KEEP:-0}" = 1 ] && return
  [ -n "$CP_PID" ] && kill -0 "$CP_PID" 2>/dev/null && kill "$CP_PID" 2>/dev/null || true
  [ -n "$PROV_PID" ] && kill -0 "$PROV_PID" 2>/dev/null && kill "$PROV_PID" 2>/dev/null || true
  docker rm -f "$CP_CTR" ${A_CTR:+"$A_CTR"} >/dev/null 2>&1 || true
  docker volume rm -f "$CP_VOL" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

{
  printf 'SMOKE %s task=WMM-20260930-02 sha=%s\n' "$NS" "$(git -C "$REPO" rev-parse HEAD)"
  printf 'docker=%s node=%s\n' "$(docker --version)" "$(node --version)"
} > "$REPORT"

chmod -R a+rX "$CATALOGUE"; chmod 777 "$POLICY"
pass "empty harness catalogue staged"

# Fresh images are required: no source bind mount is used by either image.
if docker build --no-cache -f "$REPO/Dockerfile" -t "$RT_IMAGE" "$REPO" >> "$REPORT" 2>&1; then pass "fresh user-runtime image built"; else fail "fresh user-runtime image build"; fi
if docker build --no-cache -f "$REPO/Dockerfile.control-plane" -t "$CP_IMAGE" "$REPO" >> "$REPORT" 2>&1; then pass "fresh control-plane image built"; else fail "fresh control-plane image build"; fi
[ "$FAIL" = 0 ] || { log "SMOKE RESULT: FAIL ($PASS passes, $FAIL failures)"; exit 1; }
log "runtime_image=$(docker image inspect "$RT_IMAGE" --format '{{.Id}}')"
log "control_plane_image=$(docker image inspect "$CP_IMAGE" --format '{{.Id}}')"

ADMIN_PASSWORD="$(randhex 24)"; A_PASSWORD="$(randhex 20)"
PROV_TOKEN="$(randhex 24)"; AUTH_KEY="$(randhex 32)"; SOCKET_GID="$(id -g)"
PORT="$(node -e "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")"
export WEBMM_PROVISIONER_SOCKET="$SOCK" WEBMM_PROVISIONER_TOKEN="$PROV_TOKEN"
export WEBMM_RUNTIME_AUTH_KEY="$AUTH_KEY" WEBMM_RUNTIME_IMAGE="$RT_IMAGE"
export WEBMM_AUTOMATION_ROOT="$CATALOGUE" WEBMM_DOCKER_SOCKET="${DOCKER_SOCK:-/var/run/docker.sock}"
node "$REPO/scripts/webmm-provisioner.js" >> "$REPORT" 2>&1 & PROV_PID="$!"
for _ in $(seq 1 50); do [ -S "$SOCK" ] && break; sleep .2; done
[ -S "$SOCK" ] && pass "private provisioner ready" || fail "private provisioner ready"
chmod 0750 "$SOCKDIR"
chgrp "$SOCKET_GID" "$SOCKDIR"
docker volume create "$CP_VOL" >> "$REPORT" 2>&1
docker run -d --name "$CP_CTR" --label webmm.component=control-plane --label webmm.managed-by=operator --label webmm.gateway-contract=v1 \
  --read-only --tmpfs /tmp --user 10001:10001 --group-add "$SOCKET_GID" --cap-drop ALL --security-opt no-new-privileges:true \
  -v "$CP_VOL:/var/lib/webmm" -v "$CATALOGUE:/automation:ro" -v "$POLICY:/var/lib/webmm/policy" -v "$SOCKDIR:/run/webmm" \
  -p "127.0.0.1:$PORT:3101" -e WEBMM_CP_DB_PATH=/var/lib/webmm/control-plane.db -e MULTIMANAGER_DATA_DIR=/tmp/mm-data \
  -e WEBMM_CATALOGUE_ROOT=/automation -e WEBMM_CP_POLICY_PATH=/var/lib/webmm/policy/enabled-projects.txt \
  -e WEBMM_BOOTSTRAP_ADMIN_LOGIN=smoke-admin -e WEBMM_BOOTSTRAP_ADMIN_PASSWORD="$ADMIN_PASSWORD" \
  -e WEBMM_PROVISIONER_TOKEN="$PROV_TOKEN" -e WEBMM_RUNTIME_AUTH_KEY="$AUTH_KEY" -e WEBMM_PROVISIONER_TIMEOUT_MS=60000 \
  -e "WEBMM_CP_PUBLIC_ORIGIN=http://127.0.0.1:$PORT" -e WEBMM_CP_DEV_MODE=true "$CP_IMAGE" >> "$REPORT" 2>&1
API="http://127.0.0.1:$PORT"
for _ in $(seq 1 120); do curl -sf "$API/health" >/dev/null 2>&1 && break; sleep .5; done
curl -sf "$API/health" | grep -q '"status":"ok"' && pass "fresh control plane healthy" || fail "fresh control plane healthy"

login() { local n="$1" p="$2"; curl -s -D "$WORK/$n.h" -o "$WORK/$n.json" -w '%{http_code}' -X POST "$API/api/v1/auth/login" -H 'Content-Type: application/json' -d "$(node -e "console.log(JSON.stringify({login:process.argv[1],password:process.argv[2]}))" "$n" "$p")"; }
auth() { local n="$1"; grep -i '^set-cookie:' "$WORK/$n.h" | sed -n 's/.*webmm_session=\([^;]*\).*/\1/p' | head -n1; }
csrf() { node -e "console.log(JSON.parse(require('fs').readFileSync('$WORK/$1.json')).csrfToken)"; }
ADMIN_CODE="$(login smoke-admin "$ADMIN_PASSWORD")"; ADMIN_COOKIE="$(auth smoke-admin)"; ADMIN_CSRF="$(csrf smoke-admin)"
create_user() { curl -s -o /dev/null -w '%{http_code}' -X POST "$API/api/v1/operator/users" -H "Cookie: webmm_session=$ADMIN_COOKIE" -H "X-CSRF-Token: $ADMIN_CSRF" -H 'Content-Type: application/json' -d "$(node -e "console.log(JSON.stringify({action:'create',login:process.argv[1],password:process.argv[2],role:'user'}))" "$1" "$2")"; }
[ "$ADMIN_CODE" = 200 ] && [ "$(create_user smoke-a "$A_PASSWORD")" = 201 ] && pass "isolated user created" || fail "user creation"
login smoke-a "$A_PASSWORD" >/dev/null
A_COOKIE="$(auth smoke-a)"; A_CSRF="$(csrf smoke-a)"

post() { curl -s --max-time 180 -H "Cookie: webmm_session=$1" -H "X-CSRF-Token: $2" -H 'Content-Type: application/json' -X POST "$API$3" -d "${4:-'{}'}"; }
get() { curl -s --max-time 30 -H "Cookie: webmm_session=$1" "$API$2"; }
ensure() { curl -s --max-time 70 -o "$WORK/ensure-a.json" -w '%{http_code}' -H "Cookie: webmm_session=$1" -H "X-CSRF-Token: $2" -H 'Content-Type: application/json' -X POST "$API/api/v1/runtime/ensure" -d '{}'; }
ENSURE_A_CODE="$(ensure "$A_COOKIE" "$A_CSRF")"
[ "$ENSURE_A_CODE" = 200 ] && pass "ensureRuntime returns bounded acceptance" || fail "ensureRuntime returns bounded acceptance"
runtime_state() { curl -s --max-time 5 -H "Cookie: webmm_session=$1" "$API/api/v1/runtime"; }
runtime_health() { curl -s --max-time 5 -H "Cookie: webmm_session=$1" "$API/api/v1/runtime/health"; }
wait_ready() { for _ in $(seq 1 30); do [ "$(runtime_state "$1" | tr -d '[:space:]')" = '{"state":"running"}' ] && [ "$(runtime_health "$1" | tr -d '[:space:]')" = '{"status":"ok"}' ] && return 0; sleep 2; done; return 1; }
if wait_ready "$A_COOKIE"; then
  pass "user runtime ready"
else
  fail "user runtime ready"
  log "SMOKE RESULT: FAIL ($PASS passes, $FAIL failures)"
  exit 1
fi
names() { docker exec "$CP_CTR" node -e "const D=require('/app/node_modules/better-sqlite3')('/var/lib/webmm/control-plane.db',{readonly:true});const {deriveResourceNames}=require('/app/src/control-plane/user-ids');const u=D.prepare('select user_id from cp_users where login_norm=?').get(process.argv[1]);console.log(deriveResourceNames(u.user_id).containerName)" "$1"; }
A_CTR="$(names smoke-a)"
if [ -z "$(docker port "$A_CTR")" ]; then pass "runtime publishes no browser ports"; else fail "runtime publishes no browser ports"; fi
if [ "$(docker exec "$A_CTR" id -u)" = 10001 ] \
  && docker exec "$A_CTR" sh -c 'touch /data/.smoke-owner && rm /data/.smoke-owner && touch /logs/.smoke-owner && rm /logs/.smoke-owner'; then
  pass "non-root runtime owns data and log volumes"
else
  fail "non-root runtime volume ownership"
  log "SMOKE RESULT: FAIL ($PASS passes, $FAIL failures)"
  exit 1
fi
if docker inspect "$A_CTR" --format '{{json .Mounts}}' | grep -q 'docker.sock'; then fail "runtime has no Docker capability"; else pass "runtime has no Docker capability"; fi

# --- First launch of a valid newly created profile (no browser warming). ---
create_profile() { post "$1" "$2" /api/v1/profiles "{\"name\":\"$3\",\"platform\":\"linux\",\"timezone\":\"UTC\"}"; }
PA="$(create_profile "$A_COOKIE" "$A_CSRF" cold-start-profile)"
PA_ID="$(node -e "try{console.log(JSON.parse(process.argv[1]).id||'')}catch{console.log('')}" "$PA")"
if [ -n "$PA_ID" ]; then
  pass "owner profile created"
else
  fail "owner profile created"
  log "SMOKE RESULT: FAIL ($PASS passes, $FAIL failures)"
  exit 1
fi
browser_state() { node -e "try{console.log(JSON.parse(process.argv[1]).state||'')}catch{console.log('')}" "$1"; }
browser_code() { node -e "try{const b=JSON.parse(process.argv[1]);console.log((b.failure&&b.failure.code)||(b.error&&b.error.code)||'')}catch{console.log('')}" "$1"; }
wait_browser() {
  # $1 cookie, $2 profileId, $3 want-state, $4 label; polls bounded 120s.
  local body st
  for _ in $(seq 1 60); do
    body="$(get "$1" "/api/v1/profiles/$2/browser/status")"
    st="$(browser_state "$body")"
    [ "$st" = "$3" ] && { printf '%s' "$body"; return 0; }
    [ "$st" = failed ] && [ "$3" != failed ] && { printf '%s' "$body"; return 1; }
    sleep 2
  done
  get "$1" "/api/v1/profiles/$2/browser/status"
  return 1
}
T0="$(date +%s)"
START_RESP="$(post "$A_COOKIE" "$A_CSRF" "/api/v1/profiles/$PA_ID/browser/start" '{}')"
START_HTTP_LATENCY_S="$(( $(date +%s) - T0 ))"
# The start call itself resolves after the full chain is ready; the poll below
# only confirms the durable projection. Both latencies are recorded.
if FIRST_STATUS="$(wait_browser "$A_COOKIE" "$PA_ID" running)"; then
  pass "first launch of new profile reaches running (start_call_s=$START_HTTP_LATENCY_S)"
  log "first_launch_start_call_s=$START_HTTP_LATENCY_S"
else
  fail "first launch of new profile reaches running (start_call_s=$START_HTTP_LATENCY_S code=$(browser_code "$FIRST_STATUS"))"
  log "first_launch_start_call_s=$START_HTTP_LATENCY_S"
  log "SMOKE RESULT: FAIL ($PASS passes, $FAIL failures)"
  exit 1
fi
if [ "$START_HTTP_LATENCY_S" -gt 120 ]; then fail "cold start latency within bound"; else pass "cold start latency within bound"; fi
STOP_RESP="$(post "$A_COOKIE" "$A_CSRF" "/api/v1/profiles/$PA_ID/browser/stop" '{}')"
if [ "$(browser_state "$STOP_RESP")" = stopped ] || [ "$(browser_state "$(get "$A_COOKIE" "/api/v1/profiles/$PA_ID/browser/status")")" = stopped ]; then
  pass "manual stop returns to stopped"
else
  fail "manual stop returns to stopped"
fi

# --- Forced REAL process-launch failure: SIGKILL the browser child mid-start.
# A proxy failure dies in checkProxy before any spawn and proves nothing about
# process cleanup. Here the start call runs in the background while the harness
# (operator, disposable container only) kills the actual `chrome` child as soon
# as it appears. The runtime must record an early exit, tear the attempt down
# in reverse order, settle terminal state and release the lease. If the kill
# lands after `running`, the crash path must do the same scoped settlement.
# Read-only forensics below print counts only: no internals, paths or secrets.
chain_count() {
  docker exec -i "$A_CTR" node -e '
let n=0; const target=process.argv[1];
for (const p of require("fs").readdirSync("/proc")) {
  if (!/^[0-9]+$/.test(p)) continue;
  try { if (require("fs").readFileSync("/proc/"+p+"/comm","utf8").trim()===target) n+=1; } catch {}
}
console.log(n);' "$1" 2>/dev/null || echo 0
}
kill_chrome() {
  docker exec -i "$A_CTR" node -e '
let k=0;
for (const p of require("fs").readdirSync("/proc")) {
  if (!/^[0-9]+$/.test(p)) continue;
  try {
    if (require("fs").readFileSync("/proc/"+p+"/comm","utf8").trim()==="chrome") {
      try { process.kill(Number(p),"SIGKILL"); k+=1; } catch {}
    }
  } catch {}
}
console.log(k);' 2>/dev/null || echo 0
}
durable_counts() {
  # Read-only: active lease rows and non-terminal instance rows for the profile.
  docker exec -i "$A_CTR" node -e '
const D=require("/app/node_modules/better-sqlite3")("/data/app.db",{readonly:true});
const pid=process.argv[1];
const lease=D.prepare("SELECT COUNT(*) c FROM profile_leases WHERE profile_id=?").get(pid).c;
const active=D.prepare("SELECT COUNT(*) c FROM browser_instances WHERE profile_id=? AND state IN (\x27starting\x27,\x27running\x27,\x27stopping\x27)").get(pid).c;
console.log("lease="+lease+" active="+active);' "$1" 2>/dev/null || echo "lease=? active=?"
}
post "$A_COOKIE" "$A_CSRF" "/api/v1/profiles/$PA_ID/browser/start" '{}' > "$WORK/fail-start.json" 2>&1 &
FAIL_CALL_PID="$!"
KILLED=0
for _ in $(seq 1 30); do
  if ! kill -0 "$FAIL_CALL_PID" 2>/dev/null; then break; fi
  if [ "$(chain_count chrome)" -gt 0 ]; then
    KILLED="$(kill_chrome)"
    break
  fi
  sleep 1
done
wait "$FAIL_CALL_PID" || true
FAIL_START="$(cat "$WORK/fail-start.json" 2>/dev/null || true)"
if [ "$KILLED" -gt 0 ]; then
  pass "browser child killed mid-start (process-launch failure forced)"
else
  fail "browser child killed mid-start (no chrome child observed)"
fi
FAIL_STATUS="$(get "$A_COOKIE" "/api/v1/profiles/$PA_ID/browser/status")"
if [ "$(browser_state "$FAIL_STATUS")" != running ]; then
  pass "forced process failure never appears as running (code=$(browser_code "$FAIL_STATUS"))"
else
  fail "forced process failure never appears as running"
fi
# Bounded settle: crash-vs-start-failure orderings converge here.
SETTLED=""
for _ in $(seq 1 30); do
  SETTLED="$(get "$A_COOKIE" "/api/v1/profiles/$PA_ID/browser/status")"
  case "$(browser_state "$SETTLED")" in failed|stopped) break;; esac
  sleep 2
done
if [ "$(browser_state "$SETTLED")" = failed ] || [ "$(browser_state "$SETTLED")" = stopped ]; then
  pass "forced failure settles terminal state"
else
  fail "forced failure settles terminal state"
fi
DURABLE="$(durable_counts "$PA_ID")"
if [ "$DURABLE" = "lease=0 active=0" ]; then
  pass "forced failure leaves no active lease or stale instance ($DURABLE)"
else
  fail "forced failure leaves no active lease or stale instance ($DURABLE)"
fi
if docker exec -i "$A_CTR" node - stopped < "$REPO/scripts/runtime-chain-probe.js" >/dev/null 2>&1; then
  pass "forced failure leaves no orphan browser chain"
else
  fail "forced failure leaves no orphan browser chain"
fi
# Retry with backoff: a still-releasing lease surfaces as PROFILE_BUSY first.
RETRIED=0
for _ in $(seq 1 30); do
  RETRY_START="$(post "$A_COOKIE" "$A_CSRF" "/api/v1/profiles/$PA_ID/browser/start" '{}' || true)"
  if RETRY_STATUS="$(wait_browser "$A_COOKIE" "$PA_ID" running)"; then RETRIED=1; break; fi
  if printf '%s' "$RETRY_START" | grep -q PROFILE_BUSY; then sleep 2; continue; fi
  break
done
if [ "$RETRIED" = 1 ]; then
  pass "failed profile retries cleanly after lease release"
else
  fail "failed profile retries cleanly after lease release (code=$(browser_code "$RETRY_START"))"
fi
post "$A_COOKIE" "$A_CSRF" "/api/v1/profiles/$PA_ID/browser/stop" '{}' >/dev/null || true
if docker exec -i "$A_CTR" node - stopped < "$REPO/scripts/runtime-chain-probe.js" >/dev/null 2>&1; then
  pass "final stop leaves no orphan browser chain"
else
  fail "final stop leaves no orphan browser chain"
fi

log "SMOKE RESULT: $([ "$FAIL" = 0 ] && printf PASS || printf FAIL) ($PASS passes, $FAIL failures)"
[ "$FAIL" = 0 ]
