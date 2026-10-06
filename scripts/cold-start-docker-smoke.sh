#!/usr/bin/env bash
# Cold-start fresh-image Docker verification (WMM-20260930-02 §4.3, extended WMM-20260930-03 §4.1).
#
# Linux Docker-host proof that the FIRST CloakBrowser launch of a valid newly
# created profile succeeds in a fresh user-runtime image, and that a forced
# launch failure leaves no active lease, orphan child or stale durable
# instance. Uses the production control-plane -> user-runtime path with the
# safe browser/profile API only. Prints sanitized PASS/FAIL evidence and one
# aggregate result; exits nonzero on failure.
#
# Measurement mode (WMM-20260930-03 §4.1):
#   bash scripts/cold-start-docker-smoke.sh --measure-samples 10
# builds one fresh no-cache image set, then takes N independent fresh
# first-start samples. Each sample uses a new user (new disposable runtime
# container from the freshly built image) plus a new profile; no browser is
# started before the measured launch in that sample. Records integer elapsed
# milliseconds per sample, observed min/max and one aggregate PASS/FAIL.
#
# The harness never warms the browser first, never restarts Docker, never
# prunes, and removes only resources named by this invocation.
set -euo pipefail

MEASURE_SAMPLES=0
while [ $# -gt 0 ]; do
  case "$1" in
    --measure-samples=*) MEASURE_SAMPLES="${1#--measure-samples=}"; shift ;;
    --measure-samples) shift; MEASURE_SAMPLES="${1:-0}"; shift || true ;;
    *) shift ;;
  esac
done
case "$MEASURE_SAMPLES" in ''|*[!0-9]*) MEASURE_SAMPLES=0;; esac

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
HOST_ROOT="$WORK/hostroot"
CATALOGUE="$HOST_ROOT/automation"
POLICY="$HOST_ROOT/control-plane/policy"
CP_DATA="$HOST_ROOT/control-plane"
SOCKDIR="$WORK/socket"
mkdir -p "$CATALOGUE/projects" "$POLICY" "$SOCKDIR" "$HOST_ROOT/control-plane"
chmod 755 "$WORK"; chmod 700 "$CATALOGUE" "$POLICY" "$SOCKDIR" "$HOST_ROOT/control-plane"
chmod 777 "$HOST_ROOT/control-plane"
REPORT_DIR="$REPO/.smoke-reports"; mkdir -p "$REPORT_DIR"
REPORT="$REPORT_DIR/cold-start-$NS.log"
CP_IMAGE="webmm/control-plane:$NS"
RT_IMAGE="webmm/user-runtime:$NS"
CP_CTR="webmm-control-plane"
SOCK="$SOCKDIR/provisioner.sock"
CP_PID=""; PROV_PID=""; PORT=""; A_CTR=""
MEASURE_CTRS=""; MEASURE_NETS=""
PASS=0; FAIL=0
pass() { PASS=$((PASS + 1)); printf 'PASS: %s\n' "$1" | tee -a "$REPORT"; }
fail() { FAIL=$((FAIL + 1)); printf 'FAIL: %s\n' "$1" | tee -a "$REPORT"; }
log() { printf '%s\n' "$1" >> "$REPORT"; }
randhex() { node -e "console.log(require('crypto').randomBytes($1).toString('hex'))"; }

cleanup() {
  [ "${WEBMM_SMOKE_KEEP:-0}" = 1 ] && return
  [ -n "$CP_PID" ] && kill -0 "$CP_PID" 2>/dev/null && kill "$CP_PID" 2>/dev/null || true
  [ -n "$PROV_PID" ] && kill -0 "$PROV_PID" 2>/dev/null && kill "$PROV_PID" 2>/dev/null || true
  docker rm -f "$CP_CTR" ${A_CTR:+"$A_CTR"} $MEASURE_CTRS >/dev/null 2>&1 || true
  # Invocation-scoped network disposal for measurement samples only: each
  # name was recorded from this invocation's own provisioned users. Volumes
  # stay (persistent per-user data/logs by product design); foreign
  # networks are never touched.
  for _net in $MEASURE_NETS; do
    docker network disconnect "$CP_CTR" "$_net" >/dev/null 2>&1 || true
    docker network rm "$_net" >/dev/null 2>&1 || true
  done
  rm -rf "$WORK"
}
trap cleanup EXIT

{
  printf 'SMOKE %s task=WMM-20260930-03 sha=%s measure_samples=%s\n' "$NS" "$(git -C "$REPO" rev-parse HEAD)" "$MEASURE_SAMPLES"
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
export WEBMM_HOST_ROOT="$HOST_ROOT" WEBMM_DOCKER_SOCKET="${DOCKER_SOCK:-/var/run/docker.sock}"
unset WEBMM_AUTOMATION_ROOT
node "$REPO/scripts/webmm-provisioner.js" >> "$REPORT" 2>&1 & PROV_PID="$!"
for _ in $(seq 1 50); do [ -S "$SOCK" ] && break; sleep .2; done
[ -S "$SOCK" ] && pass "private provisioner ready" || fail "private provisioner ready"
chmod 0750 "$SOCKDIR"
chgrp "$SOCKET_GID" "$SOCKDIR"
docker run -d --name "$CP_CTR" --label webmm.component=control-plane --label webmm.managed-by=operator --label webmm.gateway-contract=v1 \
  --read-only --tmpfs /tmp --user 10001:10001 --group-add "$SOCKET_GID" --cap-drop ALL --security-opt no-new-privileges:true \
  -v "$CP_DATA:/var/lib/webmm" -v "$CATALOGUE:/automation:ro" -v "$SOCKDIR:/run/webmm" \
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

# --- Measurement mode: N independent fresh first-start samples (WMM-20260930-03 §4.1). ---
if [ "$MEASURE_SAMPLES" -gt 0 ] 2>/dev/null; then
  mpost() { curl -s --max-time 180 -H "Cookie: webmm_session=$1" -H "X-CSRF-Token: $2" -H 'Content-Type: application/json' -X POST "$API$3" -d "${4:-'{}'}"; }
  mget() { curl -s --max-time 30 -H "Cookie: webmm_session=$1" "$API$2"; }
  mensure() { curl -s --max-time 70 -o "$WORK/mensure-$1.json" -w '%{http_code}' -H "Cookie: webmm_session=$2" -H "X-CSRF-Token: $3" -H 'Content-Type: application/json' -X POST "$API/api/v1/runtime/ensure" -d '{}'; }
  mstate() { curl -s --max-time 5 -H "Cookie: webmm_session=$1" "$API/api/v1/runtime"; }
  mhealth() { curl -s --max-time 5 -H "Cookie: webmm_session=$1" "$API/api/v1/runtime/health"; }
  mwait_ready() { for _ in $(seq 1 30); do [ "$(mstate "$1" | tr -d '[:space:]')" = '{"state":"running"}' ] && [ "$(mhealth "$1" | tr -d '[:space:]')" = '{"status":"ok"}' ] && return 0; sleep 2; done; return 1; }
  mnames() { docker exec "$CP_CTR" node -e "const D=require('/app/node_modules/better-sqlite3')('/var/lib/webmm/control-plane.db',{readonly:true});const {deriveResourceNames}=require('/app/src/control-plane/user-ids');const u=D.prepare('select user_id from cp_users where login_norm=?').get(process.argv[1]);console.log(deriveResourceNames(u.user_id).containerName)" "$1"; }
  mbstate() { node -e "try{console.log(JSON.parse(process.argv[1]).state||'')}catch{console.log('')}" "$1"; }
  mbcode() { node -e "try{const b=JSON.parse(process.argv[1]);console.log((b.failure&&b.failure.code)||(b.error&&b.error.code)||'')}catch{console.log('')}" "$1"; }
  mwait_browser() {
    local _c="$1" _p="$2" _want="$3" _body _st
    for _ in $(seq 1 60); do
      _body="$(mget "$_c" "/api/v1/profiles/$_p/browser/status")"
      _st="$(mbstate "$_body")"
      [ "$_st" = "$_want" ] && { printf '%s' "$_body"; return 0; }
      [ "$_st" = failed ] && [ "$_want" != failed ] && { printf '%s' "$_body"; return 1; }
      sleep 2
    done
    mget "$_c" "/api/v1/profiles/$_p/browser/status"
    return 1
  }
  now_ms() { node -e "console.log(Date.now())"; }
  mnetnames() { docker exec "$CP_CTR" node -e "const D=require('/app/node_modules/better-sqlite3')('/var/lib/webmm/control-plane.db',{readonly:true});const {deriveResourceNames}=require('/app/src/control-plane/user-ids');const u=D.prepare('select user_id from cp_users where login_norm=?').get(process.argv[1]);console.log(deriveResourceNames(u.user_id).networkName)" "$1"; }
  # Per-sample disposal of this invocation's own disposable runtime: the
  # measurement for the sample is complete, so its container and private
  # network are removed promptly (exact names recorded above). This keeps
  # Docker address-pool usage at most one sample runtime and never touches
  # foreign networks/volumes. Persistent per-user data/log volumes stay.
  mdispose() {
    docker rm -f "$1" >/dev/null 2>&1 || true
    docker network disconnect "$CP_CTR" "$2" >/dev/null 2>&1 || true
    docker network rm "$2" >/dev/null 2>&1 || true
  }
  SAMPLE_MIN=""; SAMPLE_MAX=""; SAMPLE_OK=0; SAMPLE_FAIL=0; SAMPLE_ENV_FAIL=0
  SAMPLE_VALUES=""
  for _i in $(seq 1 "$MEASURE_SAMPLES"); do
    _login="measure-$_i"; _pw="$(randhex 20)"
    if [ "$(create_user "$_login" "$_pw")" != 201 ]; then
      fail "sample $_i user provisioned"; SAMPLE_ENV_FAIL=$((SAMPLE_ENV_FAIL+1)); log "sample=$_i outcome=harness_failure"; continue
    fi
    login "$_login" "$_pw" >/dev/null
    _c="$(auth "$_login")"; _csrf="$(csrf "$_login")"
    _ctr="$(mnames "$_login")"; MEASURE_CTRS="$MEASURE_CTRS $_ctr"
    _net="$(mnetnames "$_login")"; MEASURE_NETS="$MEASURE_NETS $_net"
    # Bounded provision acceptance: the Docker daemon can transiently time
    # out right after heavy no-cache builds. Retry only the unmeasured
    # runtime provisioning (never the measured browser start, never warmed).
    # A timed-out attempt can leave its bounded volume-init helper behind;
    # drop only this sample's own helper before retrying (exact name).
    _ensured=0
    for _att in 1 2 3; do
      if [ "$(mensure "$_i" "$_c" "$_csrf")" = 200 ]; then _ensured=1; break; fi
      log "sample=$_i ensure_attempt=$_att outcome=retryable_harness"
      docker rm -f "$_ctr-volume-init" >/dev/null 2>&1 || true
      sleep 5
    done
    if [ "$_ensured" != 1 ]; then
      fail "sample $_i runtime accepted"; SAMPLE_ENV_FAIL=$((SAMPLE_ENV_FAIL+1)); log "sample=$_i outcome=harness_failure"; mdispose "$_ctr" "$_net"; continue
    fi
    if ! mwait_ready "$_c"; then
      fail "sample $_i runtime ready"; SAMPLE_ENV_FAIL=$((SAMPLE_ENV_FAIL+1)); log "sample=$_i outcome=harness_failure"; mdispose "$_ctr" "$_net"; continue
    fi
    if [ -n "$(docker port "$_ctr" 2>/dev/null)" ]; then fail "sample $_i no published browser ports"; SAMPLE_ENV_FAIL=$((SAMPLE_ENV_FAIL+1)); log "sample=$_i outcome=harness_failure"; mdispose "$_ctr" "$_net"; continue; fi
    if [ "$(docker exec "$_ctr" id -u 2>/dev/null)" != 10001 ]; then fail "sample $_i runtime uid 10001"; SAMPLE_ENV_FAIL=$((SAMPLE_ENV_FAIL+1)); log "sample=$_i outcome=harness_failure"; mdispose "$_ctr" "$_net"; continue; fi
    if docker inspect "$_ctr" --format '{{json .Mounts}}' 2>/dev/null | grep -q 'docker.sock'; then fail "sample $_i no docker capability"; SAMPLE_ENV_FAIL=$((SAMPLE_ENV_FAIL+1)); log "sample=$_i outcome=harness_failure"; mdispose "$_ctr" "$_net"; continue; fi
    _pa="$(mpost "$_c" "$_csrf" /api/v1/profiles "{\"name\":\"measure-profile-$_i\",\"platform\":\"linux\",\"timezone\":\"UTC\"}")"
    _pid="$(node -e "try{console.log(JSON.parse(process.argv[1]).id||'')}catch{console.log('')}" "$_pa")"
    if [ -z "$_pid" ]; then fail "sample $_i profile created"; SAMPLE_ENV_FAIL=$((SAMPLE_ENV_FAIL+1)); log "sample=$_i outcome=harness_failure"; mdispose "$_ctr" "$_net"; continue; fi
    _t0="$(now_ms)"
    _start="$(mpost "$_c" "$_csrf" "/api/v1/profiles/$_pid/browser/start" '{}')"
    if _st_body="$(mwait_browser "$_c" "$_pid" running)"; then
      _t1="$(now_ms)"; _el="$((_t1 - _t0))"
      pass "sample $_i first launch ready elapsed_ms=$_el"
      log "sample=$_i elapsed_ms=$_el outcome=ready"
      SAMPLE_VALUES="$SAMPLE_VALUES $_el"
      SAMPLE_OK=$((SAMPLE_OK+1))
      if [ -z "$SAMPLE_MIN" ] || [ "$_el" -lt "$SAMPLE_MIN" ]; then SAMPLE_MIN="$_el"; fi
      if [ -z "$SAMPLE_MAX" ] || [ "$_el" -gt "$SAMPLE_MAX" ]; then SAMPLE_MAX="$_el"; fi
    else
      _t1="$(now_ms)"; _el="$((_t1 - _t0))"
      fail "sample $_i first launch ready elapsed_ms=$_el code=$(mbcode "$_st_body")"
      log "sample=$_i elapsed_ms=$_el outcome=bounded_terminal_failure code=$(mbcode "$_st_body")"
      SAMPLE_VALUES="$SAMPLE_VALUES ${_el}F"
      SAMPLE_FAIL=$((SAMPLE_FAIL+1))
      if [ -z "$SAMPLE_MIN" ] || [ "$_el" -lt "$SAMPLE_MIN" ]; then SAMPLE_MIN="$_el"; fi
      if [ -z "$SAMPLE_MAX" ] || [ "$_el" -gt "$SAMPLE_MAX" ]; then SAMPLE_MAX="$_el"; fi
    fi
    mpost "$_c" "$_csrf" "/api/v1/profiles/$_pid/browser/stop" '{}' >/dev/null || true
    mdispose "$_ctr" "$_net"
  done
  log "samples_ok=$SAMPLE_OK samples_failed=$SAMPLE_FAIL harness_failures=$SAMPLE_ENV_FAIL min_ms=$SAMPLE_MIN max_ms=$SAMPLE_MAX values=$SAMPLE_VALUES"
  if [ "$SAMPLE_OK" = "$MEASURE_SAMPLES" ] && [ "$SAMPLE_ENV_FAIL" = 0 ]; then
    pass "measurement $MEASURE_SAMPLES/$MEASURE_SAMPLES first launches ready (min_ms=$SAMPLE_MIN max_ms=$SAMPLE_MAX)"
  else
    fail "measurement $SAMPLE_OK/$MEASURE_SAMPLES first launches ready (min_ms=$SAMPLE_MIN max_ms=$SAMPLE_MAX env_fail=$SAMPLE_ENV_FAIL)"
  fi
  log "SMOKE RESULT: $([ "$FAIL" = 0 ] && printf PASS || printf FAIL) ($PASS passes, $FAIL failures)"
  [ "$FAIL" = 0 ]
  exit $?
fi
[ "$ADMIN_CODE" = 200 ] && [ "$(create_user smoke-a "$A_PASSWORD")" = 201 ] && pass "isolated user created" || fail "user creation"
login smoke-a "$A_PASSWORD" >/dev/null
A_COOKIE="$(auth smoke-a)"; A_CSRF="$(csrf smoke-a)"

post() { curl -s --max-time 180 -H "Cookie: webmm_session=$1" -H "X-CSRF-Token: $2" -H 'Content-Type: application/json' -X POST "$API$3" -d "${4:-'{}'}"; }
get() { curl -s --max-time 30 -H "Cookie: webmm_session=$1" "$API$2"; }
ensure() { curl -s --max-time 70 -o "$WORK/ensure-a.json" -w '%{http_code}' -H "Cookie: webmm_session=$1" -H "X-CSRF-Token: $2" -H 'Content-Type: application/json' -X POST "$API/api/v1/runtime/ensure" -d '{}'; }
names() { docker exec "$CP_CTR" node -e "const D=require('/app/node_modules/better-sqlite3')('/var/lib/webmm/control-plane.db',{readonly:true});const {deriveResourceNames}=require('/app/src/control-plane/user-ids');const u=D.prepare('select user_id from cp_users where login_norm=?').get(process.argv[1]);console.log(deriveResourceNames(u.user_id).containerName)" "$1"; }
A_CTR="$(names smoke-a)"
ENSURE_A_CODE=""
for _att in 1 2 3; do
  ENSURE_A_CODE="$(ensure "$A_COOKIE" "$A_CSRF")"
  [ "$ENSURE_A_CODE" = 200 ] && break
  log "default ensure_attempt=$_att outcome=retryable_harness"
  # A daemon-timed-out attempt can leave its bounded volume-init helper in
  # Created state; the next attempt would 409 on the same exact name. Remove
  # only this invocation's own helper (derived name) before retrying.
  docker rm -f "$A_CTR-volume-init" >/dev/null 2>&1 || true
  sleep 5
done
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
# A_CTR resolved above (before ensure retries); names() retained for reuse.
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
KILLED=0; KILL_POLLS=0
# Bounded observation window covers the 26s server readiness budget plus host
# jitter; polls stay 1s so the kill still lands mid-start, never after settle.
for _k in $(seq 1 90); do
  if ! kill -0 "$FAIL_CALL_PID" 2>/dev/null; then break; fi
  KILL_POLLS="$_k"
  if [ "$(chain_count chrome)" -gt 0 ]; then
    KILLED="$(kill_chrome)"
    break
  fi
  sleep 1
done
wait "$FAIL_CALL_PID" || true
log "kill_polls=$KILL_POLLS killed=$KILLED"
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
wait_no_orphan() {
  # Bounded orphan-chain probe: crash teardown is asynchronous, so a
  # single-shot probe can race it. Poll up to 30s; FAIL only on a persistent
  # chain. Prints nothing internal; exit status only.
  for _ in $(seq 1 15); do
    if docker exec -i "$A_CTR" node - stopped < "$REPO/scripts/runtime-chain-probe.js" >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  return 1
}
if wait_no_orphan; then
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
if wait_no_orphan; then
  pass "final stop leaves no orphan browser chain"
else
  fail "final stop leaves no orphan browser chain"
fi

log "SMOKE RESULT: $([ "$FAIL" = 0 ] && printf PASS || printf FAIL) ($PASS passes, $FAIL failures)"
[ "$FAIL" = 0 ]
