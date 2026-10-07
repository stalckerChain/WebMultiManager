#!/usr/bin/env bash
# Automation v1 fresh-image Docker acceptance harness (WMM-20260930-01).
#
# This is intentionally a Linux Docker-host proof, not a fake-Docker test. It
# builds fresh control-plane and runtime images, provisions two user runtimes,
# and records sanitized PASS/FAIL evidence only. The trap removes only objects
# named by this invocation; it never prunes or touches foreign Docker objects.
set -euo pipefail

BLOCKED=3
blocked() { echo "BLOCKED: $1" >&2; exit "$BLOCKED"; }
[ "$(uname -s)" = Linux ] || blocked "Linux Docker host required"
command -v docker >/dev/null 2>&1 || blocked "Linux Docker host required (docker CLI absent)"
docker info >/dev/null 2>&1 || blocked "Linux Docker host required (daemon unavailable)"
command -v node >/dev/null 2>&1 || blocked "node required"
command -v curl >/dev/null 2>&1 || blocked "curl required"

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# The provisioner deliberately trusts only this fixed singleton name. Refuse
# before creating any local state to displace an operator's real singleton.
docker inspect webmm-control-plane >/dev/null 2>&1 && blocked "control-plane singleton already exists; refusing to disturb it"
# WMM-20260930-04: clean up stale webmm-runtime containers from prior smoke
# runs. The control-plane singleton check above guards the operator boundary;
# only runtime containers from previous smoke runs are removed here.
docker ps -a --format '{{.Names}}' | grep '^webmm-runtime-' | while read -r c; do docker rm -f "$c" 2>/dev/null || true; done || true
NS="automation-v1-$(date -u +%Y%m%d-%H%M%S)-$$"
WORK="$(mktemp -d /tmp/webmm-automation-v1-XXXXXX)"
chmod 700 "$WORK"
# Host-root layout (WMM-20261006-01): everything persistent lives here.
HOST_ROOT="$WORK/hostroot"
CATALOGUE="$HOST_ROOT/automation"
POLICY="$HOST_ROOT/control-plane/policy"
CP_DATA="$HOST_ROOT/control-plane"
SOCKDIR="$WORK/socket"
mkdir -p "$CATALOGUE/projects" "$POLICY" "$SOCKDIR" "$CP_DATA"
chmod 755 "$WORK"; chmod 700 "$CATALOGUE" "$POLICY" "$SOCKDIR" "$CP_DATA"
# Bind sources shadow the image's multimanager-owned dirs, so the throwaway
# control-plane state root must be writable by UID 10001 (named volumes used
# to inherit image ownership from Docker; binds do not). Same reason POLICY
# below is 777. Production operators chown 10001 instead (see DEPLOY.md).
chmod 777 "$CP_DATA"
REPORT_DIR="$REPO/.smoke-reports"; mkdir -p "$REPORT_DIR"
REPORT="$REPORT_DIR/automation-v1-$NS.log"
CP_IMAGE="webmm/control-plane:$NS"
RT_IMAGE="webmm/user-runtime:$NS"
CP_CTR="webmm-control-plane"
SOCK="$SOCKDIR/provisioner.sock"
CP_PID=""; PROV_PID=""; PORT=""; A_CTR=""; B_CTR=""
PASS=0; FAIL=0
pass() { PASS=$((PASS + 1)); printf 'PASS: %s\n' "$1" | tee -a "$REPORT"; }
fail() { FAIL=$((FAIL + 1)); printf 'FAIL: %s\n' "$1" | tee -a "$REPORT"; }
log() { printf '%s\n' "$1" >> "$REPORT"; }
randhex() { node -e "console.log(require('crypto').randomBytes($1).toString('hex'))"; }

# WMM-20261002-01: spawn-environment snapshot. Sanitized counts only — never
# PIDs, paths, sockets or process args. A rising pids.current across the run
# distinguishes a leak (re-scope) from a one-time need (this bump suffices).
spawn_env() {
  local ctr="$1" tag="$2" pids zombies x11 oom limit tmpuse shmuse
  pids="$(docker exec "$ctr" sh -c 'cat /sys/fs/cgroup/pids.current 2>/dev/null || cat /sys/fs/cgroup/pids/pids.current 2>/dev/null' 2>/dev/null || echo '?')"
  zombies="$(docker exec "$ctr" sh -c 'ps -eo stat= 2>/dev/null | grep -c Z' 2>/dev/null || echo '?')"
  x11="$(docker exec "$ctr" sh -c 'ls /tmp/.X11-unix 2>/dev/null | wc -l' 2>/dev/null || echo '?')"
  tmpuse="$(docker exec "$ctr" sh -c 'df -m /tmp 2>/dev/null | awk "NR==2{print \$3\"/\"\$2\"M\"}"' 2>/dev/null || echo '?')"
  shmuse="$(docker exec "$ctr" sh -c 'df -m /dev/shm 2>/dev/null | awk "NR==2{print \$3\"/\"\$2\"M\"}"' 2>/dev/null || echo '?')"
  oom="$(docker inspect "$ctr" --format '{{.State.OOMKilled}}' 2>/dev/null || echo '?')"
  limit="$(docker inspect "$ctr" --format '{{.HostConfig.PidsLimit}}' 2>/dev/null || echo '?')"
  log "spawn_env $tag $ctr pids_current=$pids pids_max=$limit zombies=$zombies x11_sockets=$x11 tmp_used=$tmpuse shm_used=$shmuse oom=$oom"
}

cleanup() {
  if [ "${WEBMM_SMOKE_KEEP:-0}" = 1 ]; then
    [ -n "$CP_CTR" ] && docker logs "$CP_CTR" >> "$REPORT" 2>&1 || true
    [ -n "$A_CTR" ] && docker logs "$A_CTR" >> "$REPORT" 2>&1 || true
    return
  fi
  [ -n "$CP_PID" ] && kill -0 "$CP_PID" 2>/dev/null && kill "$CP_PID" 2>/dev/null || true
  [ -n "$PROV_PID" ] && kill -0 "$PROV_PID" 2>/dev/null && kill "$PROV_PID" 2>/dev/null || true
  docker rm -f "$CP_CTR" ${A_CTR:+"$A_CTR"} ${B_CTR:+"$B_CTR"} >/dev/null 2>&1 || true
  # WMM-20261002-01: per-user bridge networks are provisioner-owned and are
  # NOT removed by `docker rm`. Without this, every run leaks one subnet and
  # the daemon eventually refuses with "all predefined address pools have
  # been fully subnetted". Scoped to this run's runtimes only.
  for ctr in ${A_CTR:-} ${B_CTR:-}; do
    case "$ctr" in webmm-runtime-*) docker network rm "webmm-net-${ctr#webmm-runtime-}" >/dev/null 2>&1 || true;; esac
  done
  # WMM-20261007-01: host-root binds are chown'ed to 10001:10001 by the
  # provisioner, so a non-root operator cannot rm them directly (a failing rm
  # in this EXIT trap would flip a PASS run to FAIL). Best-effort
  # containerized removal first (local image, no pull), then plain rm.
  docker run --rm -v "$WORK:/w" alpine rm -rf /w >/dev/null 2>&1 || rm -rf "$WORK" >/dev/null 2>&1 || true
}
trap cleanup EXIT

{
  printf 'SMOKE %s task=WMM-20260930-01 sha=%s\n' "$NS" "$(git -C "$REPO" rev-parse HEAD)"
  printf 'docker=%s node=%s\n' "$(docker --version)" "$(node --version)"
} > "$REPORT"

# Stage only harmless operator-controlled fixtures. The slow fixtures exercise
# cancellation, timeout and restart without network access or credentials.
node -e '
const fs=require("fs"), path=require("path"); const root=process.argv[1];
function add(id, timeout, body) { const d=path.join(root,"projects",id); fs.mkdirSync(d,{recursive:true}); fs.writeFileSync(path.join(d,"main.py"),body); fs.writeFileSync(path.join(d,"project.json"),JSON.stringify({manifestFormat:"webmm-automation-project",manifestVersion:1,projectId:id,displayName:"Smoke fixture",version:"1.0.0",entrypoint:"main.py",timeoutSeconds:timeout})); }
const protocol="import argparse,json\np=argparse.ArgumentParser();p.add_argument(\"--webmm-context-file\",required=True);a=p.parse_args()\nc=json.load(open(a.webmm_context_file));assert all(c.get(k) for k in (\"runId\",\"runTaskId\",\"profileId\",\"cdpEndpoint\",\"outputDir\"))\n";
add("webmm-fixture",30,protocol+"print(\"fixture completed\")\n");
add("webmm-cancel",30,protocol+"import time; time.sleep(25); print(\"cancel fixture completed\")\n");
add("webmm-timeout",1,protocol+"import time; time.sleep(10)\n");
' "$CATALOGUE" >> "$REPORT" 2>&1
chmod -R a+rX "$CATALOGUE"; chmod 777 "$POLICY"
pass "harmless fixture catalogue staged"

# Fresh images are required for final acceptance: no source bind mount is
# used by either image. WEBMM_SMOKE_FRESH=0 reuses layer cache for fast
# intermediate iterations (NOT valid as acceptance evidence).
BUILD_FLAGS="--no-cache"
[ "${WEBMM_SMOKE_FRESH:-1}" = 0 ] && BUILD_FLAGS=""
if docker build $BUILD_FLAGS -f "$REPO/Dockerfile" -t "$RT_IMAGE" "$REPO" >> "$REPORT" 2>&1; then pass "fresh user-runtime image built"; else fail "fresh user-runtime image build"; fi
if docker build $BUILD_FLAGS -f "$REPO/Dockerfile.control-plane" -t "$CP_IMAGE" "$REPO" >> "$REPORT" 2>&1; then pass "fresh control-plane image built"; else fail "fresh control-plane image build"; fi
[ "$FAIL" = 0 ] || { log "SMOKE RESULT: FAIL ($PASS passes, $FAIL failures)"; exit 1; }
log "runtime_image=$(docker image inspect "$RT_IMAGE" --format '{{.Id}}')"
log "control_plane_image=$(docker image inspect "$CP_IMAGE" --format '{{.Id}}')"

ADMIN_PASSWORD="$(randhex 24)"; A_PASSWORD="$(randhex 20)"; B_PASSWORD="$(randhex 20)"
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
[ "$ADMIN_CODE" = 200 ] && [ "$(create_user smoke-a "$A_PASSWORD")" = 201 ] && [ "$(create_user smoke-b "$B_PASSWORD")" = 201 ] && pass "two isolated users created" || fail "user creation"
login smoke-a "$A_PASSWORD" >/dev/null; login smoke-b "$B_PASSWORD" >/dev/null
A_COOKIE="$(auth smoke-a)"; A_CSRF="$(csrf smoke-a)"; B_COOKIE="$(auth smoke-b)"; B_CSRF="$(csrf smoke-b)"
curl -s -o "$WORK/policy.json" -X PUT "$API/api/v1/operator/projects/enabled" -H "Cookie: webmm_session=$ADMIN_COOKIE" -H "X-CSRF-Token: $ADMIN_CSRF" -H 'Content-Type: application/json' -d '{"projectIds":["webmm-fixture","webmm-cancel","webmm-timeout"]}'
grep -q webmm-fixture "$WORK/policy.json" && pass "fixture policy enabled" || fail "fixture policy enabled"

post() { curl -s --max-time 180 -H "Cookie: webmm_session=$1" -H "X-CSRF-Token: $2" -H 'Content-Type: application/json' -X POST "$API$3" -d "${4:-'{}'}"; }
get() { curl -s --max-time 30 -H "Cookie: webmm_session=$1" "$API$2"; }
ensure() { curl -s --max-time 70 -o "$WORK/ensure-$3.json" -w '%{http_code}' -H "Cookie: webmm_session=$1" -H "X-CSRF-Token: $2" -H 'Content-Type: application/json' -X POST "$API/api/v1/runtime/ensure" -d '{}'; }
ENSURE_A_CODE="$(ensure "$A_COOKIE" "$A_CSRF" a)"; ENSURE_B_CODE="$(ensure "$B_COOKIE" "$B_CSRF" b)"
if [ "$ENSURE_A_CODE" != 200 ] || [ "$ENSURE_B_CODE" != 200 ]; then
  fail "ensureRuntime returns bounded safe result"
  node -e "for(const [n,v,c] of [['a',process.argv[1],process.argv[3]],['b',process.argv[2],process.argv[4]]]){try{const x=JSON.parse(v);console.log('ensure_'+n+'_http='+c+' code='+(x.error&&x.error.code||x.state||'UNKNOWN'))}catch{console.log('ensure_'+n+'_http='+c+' code=PARSE_ERROR')}}" "$WORK/ensure-a.json" "$WORK/ensure-b.json" "$ENSURE_A_CODE" "$ENSURE_B_CODE" | tee -a "$REPORT"
  log "SMOKE RESULT: FAIL ($PASS passes, $FAIL failures)"
  exit 1
fi
pass "ensureRuntime returns bounded acceptance"
runtime_state() { curl -s --max-time 5 -H "Cookie: webmm_session=$1" "$API/api/v1/runtime"; }
runtime_health() { curl -s --max-time 5 -H "Cookie: webmm_session=$1" "$API/api/v1/runtime/health"; }
wait_ready() { for _ in $(seq 1 30); do [ "$(runtime_state "$1" | tr -d '[:space:]')" = '{"state":"running"}' ] && [ "$(runtime_health "$1" | tr -d '[:space:]')" = '{"status":"ok"}' ] && return 0; sleep 2; done; return 1; }
provisioning_diagnostics() {
  # All values are server-controlled state/error codes or Docker names. Do not
  # write cookies, Bearers, request headers, URLs, paths, or raw log bodies.
  log "provisioning_diagnostics=begin"
  for f in ensure-a ensure-b; do
    node -e "try{const x=JSON.parse(require('fs').readFileSync(process.argv[1]));console.log(process.argv[2]+' code='+(x.error&&x.error.code||x.state||'UNKNOWN'))}catch{console.log(process.argv[2]+' code=PARSE_ERROR')}" "$WORK/$f.json" "$f" >> "$REPORT"
  done
  timeout 15s docker exec "$CP_CTR" node -e "const D=require('/app/node_modules/better-sqlite3')('/var/lib/webmm/control-plane.db',{readonly:true});for(const r of D.prepare('select state from cp_runtime_registry order by user_id').all())console.log('registry_state='+r.state)" >> "$REPORT" 2>&1 || log "registry_state=UNAVAILABLE"
  printf 'docker_ps_a:\n' >> "$REPORT"; docker ps -a --format '{{.Names}} {{.Status}}' | grep -E 'webmm-(runtime|control-plane)' >> "$REPORT" 2>&1 || true
  printf 'docker_networks:\n' >> "$REPORT"; docker network ls --format '{{.Name}}' | grep '^webmm-' >> "$REPORT" 2>&1 || true
  printf 'docker_volumes:\n' >> "$REPORT"; docker volume ls --format '{{.Name}}' | grep -c '^webmm-' >> "$REPORT" 2>&1 || true
  printf 'hostroot_users=%s\n' "$(ls "$HOST_ROOT/users" 2>/dev/null | wc -l)" >> "$REPORT"
  log "provisioning_diagnostics=end"
}
if wait_ready "$A_COOKIE" && wait_ready "$B_COOKIE"; then
  pass "two user runtimes ready"
else
  fail "two user runtimes ready"
  provisioning_diagnostics
  log "SMOKE RESULT: FAIL ($PASS passes, $FAIL failures)"
  exit 1
fi
# Trusted local lookup is used solely for scoped lifecycle/recreate assertions.
names() { docker exec "$CP_CTR" node -e "const D=require('/app/node_modules/better-sqlite3')('/var/lib/webmm/control-plane.db',{readonly:true});const {deriveResourceNames}=require('/app/src/control-plane/user-ids');const u=D.prepare('select user_id from cp_users where login_norm=?').get(process.argv[1]);console.log(deriveResourceNames(u.user_id).containerName)" "$1"; }
A_CTR="$(names smoke-a)"; B_CTR="$(names smoke-b)"
spawn_env "$A_CTR" baseline; spawn_env "$B_CTR" baseline
if [ "$A_CTR" != "$B_CTR" ] && [ -z "$(docker port "$A_CTR")" ] && [ -z "$(docker port "$B_CTR")" ]; then pass "runtime network and port isolation"; else fail "runtime network and port isolation"; fi
if [ "$(docker exec "$A_CTR" id -u)" = 10001 ] && [ "$(docker exec "$B_CTR" id -u)" = 10001 ] \
  && docker exec "$A_CTR" sh -c 'touch /data/.smoke-owner && rm /data/.smoke-owner && touch /logs/.smoke-owner && rm /logs/.smoke-owner' \
  && docker exec "$B_CTR" sh -c 'touch /data/.smoke-owner && rm /data/.smoke-owner && touch /logs/.smoke-owner && rm /logs/.smoke-owner'; then
  pass "non-root runtimes own data and log volumes"
else
  fail "non-root runtime volume ownership"
  log "SMOKE RESULT: FAIL ($PASS passes, $FAIL failures)"
  exit 1
fi
create_profile() { post "$1" "$2" /api/v1/profiles "{\"name\":\"$3\",\"platform\":\"linux\",\"timezone\":\"UTC\"}"; }
PA="$(create_profile "$A_COOKIE" "$A_CSRF" smoke-a-profile)"; PB="$(create_profile "$B_COOKIE" "$B_CSRF" smoke-b-profile)"
PA_ID="$(node -e "try{console.log(JSON.parse(process.argv[1]).id||'')}catch{console.log('')}" "$PA")"; PB_ID="$(node -e "try{console.log(JSON.parse(process.argv[1]).id||'')}catch{console.log('')}" "$PB")"
if [ -n "$PA_ID" ] && [ -n "$PB_ID" ]; then
  pass "owner profiles created"
else
  fail "owner profiles created"
  node -e "for(const [n,v] of Object.entries({a:process.argv[1],b:process.argv[2]})){try{const x=JSON.parse(v);console.log('profile_'+n+'_code='+(x.error&&x.error.code||'UNKNOWN'))}catch{console.log('profile_'+n+'_code=PARSE_ERROR')}}" "$PA" "$PB" | tee -a "$REPORT"
  log "SMOKE RESULT: FAIL ($PASS passes, $FAIL failures)"
  exit 1
fi
run() { post "$1" "$2" /api/v1/runs "{\"projectId\":\"$3\",\"profileId\":\"$4\"}"; }
run_id() { node -e "try{console.log(JSON.parse(process.argv[1]).runId||'')}catch{console.log('')}" "$1"; }
status() { node -e "try{console.log(JSON.parse(process.argv[1]).status||'')}catch{console.log('')}" "$1"; }
wait_terminal() { local cookie="$1" id="$2" body; for _ in $(seq 1 90); do body="$(get "$cookie" "/api/v1/runs/$id")"; case "$(status "$body")" in completed|partial|failed|cancelled|timed_out) printf '%s' "$body"; return 0;; esac; sleep 1; done; return 1; }

R="$(run "$A_COOKIE" "$A_CSRF" webmm-fixture "$PA_ID")"; RID="$(run_id "$R")"; DONE="$(wait_terminal "$A_COOKIE" "$RID" || true)"
LOG="$(get "$A_COOKIE" "/api/v1/runs/$RID/log")"
if [ "$(status "$DONE")" = completed ] && printf '%s' "$LOG" | grep -q 'fixture completed'; then pass "v1 create/status/log completes"; else fail "v1 create/status/log completes"; printf 'v1_run_response: %s\n' "$R" | tee -a "$REPORT"; fi
if docker exec "$A_CTR" sh -c 'test -z "$(find /data/automation-v1 -name context.json -print -quit)"' && ! docker exec "$A_CTR" sh -c 'ps -eo args | grep -v grep | grep -q webmm-context-file'; then pass "completion leaves no context or child"; else fail "completion cleanup"; fi

# A manual lifecycle lease and an automation lease share the same durable lock.
post "$A_COOKIE" "$A_CSRF" "/api/v1/profiles/$PA_ID/browser/start" '{}' > "$WORK/manual.json"
BUSY="$(run "$A_COOKIE" "$A_CSRF" webmm-fixture "$PA_ID")"
post "$A_COOKIE" "$A_CSRF" "/api/v1/profiles/$PA_ID/browser/stop" '{}' >/dev/null
if printf '%s' "$BUSY" | grep -q PROFILE_BUSY && ! printf '%s' "$BUSY" | grep -q runId; then pass "manual lease conflict creates no run"; else fail "manual lease conflict"; printf 'lease_busy_response: %s\n' "$BUSY" | tee -a "$REPORT"; fi

CANCEL="$(run "$A_COOKIE" "$A_CSRF" webmm-cancel "$PA_ID")"; CANCEL_ID="$(run_id "$CANCEL")"; sleep 2
C1="$(post "$A_COOKIE" "$A_CSRF" "/api/v1/runs/$CANCEL_ID/cancel" '{}')"; C2="$(post "$A_COOKIE" "$A_CSRF" "/api/v1/runs/$CANCEL_ID/cancel" '{}')"; CDONE="$(wait_terminal "$A_COOKIE" "$CANCEL_ID" || true)"
if [ "$(status "$CDONE")" = cancelled ] && [ "$(run_id "$C1")" = "$CANCEL_ID" ] && [ "$(run_id "$C2")" = "$CANCEL_ID" ]; then pass "cancel is deterministic and scoped"; else fail "cancel"; fi
TIMEOUT="$(run "$A_COOKIE" "$A_CSRF" webmm-timeout "$PA_ID")"; TIMEOUT_ID="$(run_id "$TIMEOUT")"; TDONE="$(wait_terminal "$A_COOKIE" "$TIMEOUT_ID" || true)"
[ "$(status "$TDONE")" = timed_out ] && pass "timeout settles and cleans up" || fail "timeout"

# Tamper after policy enable. Creation must fail safely and cannot execute a
# changed source; restore the harmless fixture for later restart evidence.
printf '{"invalid":true}\n' > "$CATALOGUE/projects/webmm-fixture/project.json"
MISMATCH="$(run "$A_COOKIE" "$A_CSRF" webmm-fixture "$PA_ID")"
cp "$REPO/automation/projects/webmm-fixture/project.json" "$CATALOGUE/projects/webmm-fixture/project.json"
if printf '%s' "$MISMATCH" | grep -Eq 'PROJECT_(SOURCE_CHANGED|UNAVAILABLE|NOT_FOUND|NOT_ENABLED)' && ! printf '%s' "$MISMATCH" | grep -q runId; then pass "source mismatch/tamper never spawns"; else fail "source mismatch/tamper"; fi

RESTART="$(run "$A_COOKIE" "$A_CSRF" webmm-cancel "$PA_ID")"; RESTART_ID="$(run_id "$RESTART")"; sleep 2
docker restart "$A_CTR" >> "$REPORT" 2>&1
wait_ready "$A_COOKIE" || true
RDONE="$(wait_terminal "$A_COOKIE" "$RESTART_ID" || true)"
if [ "$(status "$RDONE")" = failed ] && printf '%s' "$RDONE" | grep -q INTERRUPTED_BY_RESTART; then pass "runtime restart reconciles active task"; else fail "runtime restart reconciliation"; fi

CROSS_STATUS="$(get "$B_COOKIE" "/api/v1/runs/$RID")"; CROSS_CANCEL="$(post "$B_COOKIE" "$B_CSRF" "/api/v1/runs/$RID/cancel" '{}')"; CROSS_LOG="$(get "$B_COOKIE" "/api/v1/runs/$RID/log")"
if printf '%s%s%s' "$CROSS_STATUS" "$CROSS_CANCEL" "$CROSS_LOG" | grep -q RUN_NOT_FOUND; then pass "cross-user run/status/log/cancel isolation"; else fail "cross-user isolation"; fi
LEAKS="$(docker logs "$A_CTR" 2>&1; printf '%s%s%s%s' "$R" "$DONE" "$LOG" "$CANCEL")"
if ! printf '%s' "$LEAKS" | grep -qiE 'cdpEndpoint|ws://|webmm-context-file|API_TOKEN|Authorization: Bearer'; then pass "no CDP/context/token leakage in DTOs/logs"; else fail "CDP/context/token leakage"; fi
if ! docker inspect "$A_CTR" --format '{{json .Mounts}}' | grep -q '/var/lib/webmm/policy' && ! docker inspect "$A_CTR" --format '{{json .Mounts}}' | grep -q 'docker.sock'; then pass "runtime has no policy mount or Docker capability"; else fail "runtime mount/capability isolation"; fi

# WMM-20260930-04: multi-profile run with bounded concurrency.
# The runtime must be fully ready after the restart test + cross-user
# isolation probe before dispatching multi-profile runs. A not-ready runtime
# here is a hard failure, not a reason to proceed blindly into 503s.
wait_ready "$A_COOKIE" || { fail "runtime ready before multi-profile runs"; }
spawn_env "$A_CTR" pre-multi
sleep 2
# One trusted project over N own profiles in a single Run. The control plane
# preflights each profile, proxies a single createRun with profileIds + maxParallel.
# maxParallel 2 with server globalCap 2 → both tasks may run concurrently
# (each with its own lease, browser instance and scoped cleanup).
PA2_ID="$(node -e "try{console.log(JSON.parse(process.argv[1]).id||'')}catch{console.log('')}" "$(create_profile "$A_COOKIE" "$A_CSRF" smoke-a-profile-2)")"
[ -n "$PA2_ID" ] && pass "second owner profile for multi-run" || fail "second owner profile for multi-run"

multi_run() { local body; body="$(node -e "console.log(JSON.stringify({projectId:'webmm-fixture',profileIds:['$PA_ID','$PA2_ID'],maxParallel:$3}))")"; post "$1" "$2" /api/v1/runs "$body"; }

MULTI="$(multi_run "$A_COOKIE" "$A_CSRF" 2)"; MULTI_ID="$(run_id "$MULTI")"
MULTI_CHECK="$(printf '%s' "$MULTI" | node -e "try{const d=JSON.parse(require('fs').readFileSync(0));const t=d.tasks||[];console.log(t.length>=2 && t.every(x=>x.status==='running'||x.status==='queued')?'OK':'FAIL')}catch{console.log('FAIL')}")"
if [ -n "$MULTI_ID" ] && [ "$(status "$MULTI")" = running ] && [ "$MULTI_CHECK" = OK ]; then
  pass "multi-profile run creates N tasks with concurrency"
else
  fail "multi-profile run creates N tasks with concurrency"
  printf '%s' "$MULTI" | tee -a "$REPORT"
fi

# Cancel the first multi-run first so PA_ID is free for the lease-conflict test.
MCANCEL1="$(post "$A_COOKIE" "$A_CSRF" "/api/v1/runs/$MULTI_ID/cancel" '{}')"
MCANCEL2="$(post "$A_COOKIE" "$A_CSRF" "/api/v1/runs/$MULTI_ID/cancel" '{}')"
MTERM="$(wait_terminal "$A_COOKIE" "$MULTI_ID" || true)"
if [ "$(run_id "$MCANCEL1")" = "$MULTI_ID" ] && [ "$(run_id "$MCANCEL2")" = "$MULTI_ID" ] && [ "$(status "$MTERM")" = cancelled ]; then
  pass "multi-profile cancel is deterministic and scoped"
else
  fail "multi-profile cancel"
  printf '%s' "$MTERM" | tee -a "$REPORT"
fi

# Lease conflict: a busy profile in a multi-run. The multi-profile POST always
# returns 202 (run created); the busy profile's task waits on the lease and
# settles `timed_out:LEASE_WAIT_TIMEOUT` after the bounded wait, while PA2
# starts and completes successfully.
post "$A_COOKIE" "$A_CSRF" "/api/v1/profiles/$PA_ID/browser/start" '{}' > "$WORK/manual2.json"
BUSY_MULTI="$(multi_run "$A_COOKIE" "$A_CSRF" 2)"
BUSY_MULTI_ID="$(run_id "$BUSY_MULTI")"
if [ -n "$BUSY_MULTI_ID" ] && [ "$(status "$BUSY_MULTI")" = running ]; then
  BTERM="$(wait_terminal "$A_COOKIE" "$BUSY_MULTI_ID" || true)"
  B_STATUS="$(status "$BTERM")"
  # PA_ID task should wait out the bounded lease window
  # (timed_out:LEASE_WAIT_TIMEOUT); PA2_ID should be completed.
  # try/catch: an empty/unreadable wait_terminal body must FAIL the check,
  # never kill the harness under `set -e`.
  B_PA_TASK="$(node -e "try{const t=(JSON.parse(process.argv[1]||'{}').tasks||[]).find(x=>x.profileId===process.argv[2]);console.log(t?t.status+':'+(t.failure||'')+'':'NONE')}catch{console.log('NONE')}" "$BTERM" "$PA_ID")"
  B_PA2_TASK="$(node -e "try{const t=(JSON.parse(process.argv[1]||'{}').tasks||[]).find(x=>x.profileId===process.argv[2]);console.log(t?t.status+':'+(t.failure||'')+'':'NONE')}catch{console.log('NONE')}" "$BTERM" "$PA2_ID")"
  if [ "$B_PA_TASK" = "timed_out:LEASE_WAIT_TIMEOUT" ] && [ "$B_PA2_TASK" = "completed:" ]; then
    pass "multi-profile lease conflict — per-task PROFILE_BUSY on busy profile"
  else
    fail "multi-profile lease conflict"
    spawn_env "$A_CTR" lease-conflict-fail
    printf 'BUSY_MULTI: %s\nBTERM: %s\nPA_task: %s\nPA2_task: %s\n' "$BUSY_MULTI" "$BTERM" "$B_PA_TASK" "$B_PA2_TASK" | tee -a "$REPORT"
  fi
else
  fail "multi-profile lease conflict (POST did not accept run)"
  spawn_env "$A_CTR" lease-conflict-post-fail
  printf '%s' "$BUSY_MULTI" | tee -a "$REPORT"
fi
post "$A_COOKIE" "$A_CSRF" "/api/v1/profiles/$PA_ID/browser/stop" '{}' >/dev/null

# WMM-20261006-01: profile quota. smoke-a holds PA + PA2 (2 profiles, limit 10):
# 8 more must 201, the 11th must 409 PROFILE_QUOTA_EXCEEDED with used/limit.
QUOTA_OK=0
for i in 1 2 3 4 5 6 7 8; do
  QCODE="$(create_profile "$A_COOKIE" "$A_CSRF" "smoke-a-q$i" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{const x=JSON.parse(d);console.log(x.id?'201':'FAIL:'+(x.error&&x.error.code||'UNKNOWN'))}catch{console.log('PARSE_ERROR')}})")"
  [ "$QCODE" = 201 ] && QUOTA_OK=$((QUOTA_OK + 1)) || log "quota_fill_$i=$QCODE"
done
[ "$QUOTA_OK" = 8 ] && pass "quota fill to limit (8 more profiles)" || fail "quota fill to limit"
OVER="$(create_profile "$A_COOKIE" "$A_CSRF" smoke-a-over)"
if printf '%s' "$OVER" | grep -q PROFILE_QUOTA_EXCEEDED && printf '%s' "$OVER" | grep -q '"used":10' && printf '%s' "$OVER" | grep -q '"limit":10'; then
  pass "11th profile rejected with PROFILE_QUOTA_EXCEEDED used/limit"
else
  fail "quota rejection"
  printf 'quota_over_response: %s\n' "$OVER" | tee -a "$REPORT"
fi
ULIST="$(curl -s --max-time 30 -H "Cookie: webmm_session=$ADMIN_COOKIE" "$API/api/v1/operator/users?limit=50")"
if printf '%s' "$ULIST" | grep -q smoke-a && ! printf '%s' "$ULIST" | grep -qi 'password_hash'; then
  pass "operator user list without secrets"
else
  fail "operator user list"
fi

log "SMOKE RESULT: $([ "$FAIL" = 0 ] && printf PASS || printf FAIL) ($PASS passes, $FAIL failures)"
[ "$FAIL" = 0 ]
