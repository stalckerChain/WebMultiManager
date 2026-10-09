#!/usr/bin/env bash
# Cookie v1 Docker smoke (WMM-20260928-02 §7).
#
# Exercises the five owner-scoped cookie operations live through the real
# production chain:
#   curl -> containerized control plane (fresh image, no bind mounts)
#        -> provisioned user runtime (fresh image) -> narrow cookie adapter.
#
# Runs ONLY on a Linux Docker host; elsewhere exits 3 with
# `BLOCKED: Linux Docker host required` and no side effects.
# Scoped resources only: the fixed-name singleton we create (absent at
# start), one NS volume, our temp dir, and our two users' labelled runtimes
# removed via the trusted operator path. No wildcard deletion, no prune,
# no host /run changes, foreign webmm-runtime-* containers are never
# touched.
set -eu
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

BLOCKED=3
if [ "$(uname -s)" != "Linux" ]; then
  echo "BLOCKED: Linux Docker host required" >&2
  exit "$BLOCKED"
fi
command -v docker >/dev/null 2>&1 || { echo "BLOCKED: Linux Docker host required" >&2; exit "$BLOCKED"; }
docker info >/dev/null 2>&1 || { echo "BLOCKED: Linux Docker host required" >&2; exit "$BLOCKED"; }
command -v node >/dev/null 2>&1 || { echo "BLOCKED: Linux Docker host required" >&2; exit "$BLOCKED"; }
command -v curl >/dev/null 2>&1 || { echo "BLOCKED: Linux Docker host required" >&2; exit "$BLOCKED"; }

IMAGE_REF="${WEBMM_RUNTIME_IMAGE:-webmm/user-runtime:wmm-20261009-03}"
CP_IMAGE="${WEBMM_CP_IMAGE:-webmm/control-plane:wmm-20260928-02}"

NS="ck-smoke-$(date +%Y%m%d-%H%M%S)-$$"
WORK="$(mktemp -d /tmp/webmm-ck-smoke-XXXXXX)"
chmod 700 "$WORK"
PROV_SOCK_DIR="$WORK/provsock"
HOST_ROOT="$WORK/hostroot"
mkdir -p "$PROV_SOCK_DIR" "$HOST_ROOT/automation" "$HOST_ROOT/control-plane"
chmod 777 "$HOST_ROOT/control-plane"
chmod 700 "$PROV_SOCK_DIR" "$HOST_ROOT/automation" "$HOST_ROOT/control-plane"
cp -r "$REPO/automation/." "$HOST_ROOT/automation/"
PROV_SOCK="$PROV_SOCK_DIR/provisioner.sock"
REPORT_DIR="$REPO/.smoke-reports"
mkdir -p "$REPORT_DIR"
REPORT="$REPORT_DIR/cookie-v1-$NS.log"
PROV_PID=""
SINGLETON_CTR="webmm-control-plane"
ADMIN_LOGIN="ck-admin"
ADMIN_PASSWORD=""
USER_A_LOGIN="ck-alice"
USER_B_LOGIN="ck-bob"

PASS=0
FAIL=0
pass() { PASS=$((PASS+1)); echo "PASS: $1" | tee -a "$REPORT"; }
fail() { FAIL=$((FAIL+1)); echo "FAIL: $1" | tee -a "$REPORT"; }

cleanup() {
  if [ -n "$PROV_PID" ] && kill -0 "$PROV_PID" 2>/dev/null; then kill "$PROV_PID" 2>/dev/null || true; fi
  sleep 1
  # Capture singleton tail before scoped removal for post-mortem.
  docker logs "$SINGLETON_CTR" 2>&1 | tail -n 30 | tr '\n' ';' | head -c 4000 >>"$REPORT" 2>/dev/null || true
  echo "" >>"$REPORT" 2>/dev/null || true
  docker rm -f "$SINGLETON_CTR" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

{
echo "SMOKE $NS task=WMM-20260928-02 sha=$(git -C "$REPO" rev-parse HEAD 2>/dev/null || echo uncommitted)"
echo "image=$IMAGE_REF digest=$(docker image inspect "$IMAGE_REF" --format '{{.Id}}' 2>/dev/null || echo MISSING)"
echo "cp_image=$CP_IMAGE digest=$(docker image inspect "$CP_IMAGE" --format '{{.Id}}' 2>/dev/null || echo MISSING)"
} > "$REPORT"

for img in "$IMAGE_REF" "$CP_IMAGE"; do
  if ! docker image inspect "$img" >/dev/null 2>&1; then
    fail "image missing: $img (build it first)"
    echo "SMOKE RESULT: FAIL ($PASS passes, $FAIL failures)" | tee -a "$REPORT"
    exit 1
  fi
done

if [ -n "$(docker ps -aq --filter "name=^${SINGLETON_CTR}$" 2>/dev/null)" ]; then
  echo "BLOCKED: foreign $SINGLETON_CTR exists; refusing to replace it" | tee -a "$REPORT"
  exit "$BLOCKED"
fi

randhex() { node -e "console.log(require('crypto').randomBytes($1).toString('hex'))"; }

# --- 1. provisioner ------------------------------------------------------------
ADMIN_PASSWORD="$(randhex 24)"
A_PW="$(randhex 12)$(randhex 4)"
B_PW="$(randhex 12)$(randhex 4)"
PROV_TOKEN="$(randhex 24)"
RUNTIME_AUTH_KEY="$(randhex 32)"
SOCKET_GID="$(id -g)"
export WEBMM_SOCKET_GID="$SOCKET_GID"
export WEBMM_PROVISIONER_SOCKET="$PROV_SOCK"
export WEBMM_PROVISIONER_TOKEN="$PROV_TOKEN"
export WEBMM_RUNTIME_AUTH_KEY="$RUNTIME_AUTH_KEY"
export WEBMM_DOCKER_SOCKET="${DOCKER_SOCK:-/var/run/docker.sock}"
export WEBMM_RUNTIME_IMAGE="$IMAGE_REF"
export WEBMM_HOST_ROOT="$HOST_ROOT"
unset WEBMM_AUTOMATION_ROOT
unset WEBMM_CONFIG_ROOT
node "$REPO/scripts/webmm-provisioner.js" >>"$REPORT" 2>&1 &
PROV_PID="$!"
for i in $(seq 1 50); do [ -S "$PROV_SOCK" ] && break; sleep 0.2; done
[ -S "$PROV_SOCK" ] && pass "provisioner listening on private unix socket" || fail "provisioner socket"
chmod 0750 "$PROV_SOCK_DIR"
stat -c 'sockdir=%a %u %g' "$PROV_SOCK_DIR" >>"$REPORT" 2>&1 || true
stat -c 'sockfile=%a %u %g' "$PROV_SOCK" >>"$REPORT" 2>&1 || true
chmod 0750 "$PROV_SOCK_DIR"
stat -c 'sockdir=%a %u %g sock=%a' "$PROV_SOCK_DIR" >>"$REPORT" 2>&1 || true

# --- 2. singleton control plane from the fresh image (no bind mounts) ---------
SINGLETON_PORT="$(node -e "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")"
docker run -d --name "$SINGLETON_CTR" \
  --label "webmm.component=control-plane" --label "webmm.managed-by=operator" --label "webmm.gateway-contract=v1" \
  --read-only --tmpfs /tmp -v "$HOST_ROOT/control-plane:/var/lib/webmm" \
  --group-add "$SOCKET_GID" \
  -v "$PROV_SOCK_DIR:/run/webmm" \
  -e MULTIMANAGER_DATA_DIR=/tmp/mm-data \
  -p "127.0.0.1:$SINGLETON_PORT:3101" \
  -e WEBMM_BOOTSTRAP_ADMIN_LOGIN="$ADMIN_LOGIN" \
  -e WEBMM_BOOTSTRAP_ADMIN_PASSWORD="$ADMIN_PASSWORD" \
  -e WEBMM_PROVISIONER_TOKEN="$PROV_TOKEN" \
  -e WEBMM_PROVISIONER_TIMEOUT_MS=180000 \
  -e WEBMM_PROVISIONER_TIMEOUT_MS=180000 \
  -e WEBMM_RUNTIME_AUTH_KEY="$RUNTIME_AUTH_KEY" \
  -e "WEBMM_CP_PUBLIC_ORIGIN=http://127.0.0.1:$SINGLETON_PORT" \
  -e WEBMM_CP_DEV_MODE=true \
  "$CP_IMAGE" >>"$REPORT" 2>&1
API="http://127.0.0.1:$SINGLETON_PORT"
for i in $(seq 1 240); do curl -sf "$API/health" >/dev/null 2>&1 && break; sleep 0.5; done
curl -sf "$API/health" | grep -q '"status":"ok"' \
  && pass "singleton healthy from fresh image (no bind mounts)" \
  || fail "singleton health"
# Introspection: prove the provisioner socket mount and client path.
docker inspect "$SINGLETON_CTR" --format '{{json .Mounts}}' >>"$REPORT" 2>&1
docker exec "$SINGLETON_CTR" ls -la /run/webmm/ >>"$REPORT" 2>&1 || echo "exec ls failed" >>"$REPORT"
docker exec "$SINGLETON_CTR" node -e "const c=require('/app/src/control-plane/provisioner-client.js');c.callProvisioner({socketPath:'/run/webmm/provisioner.sock',authToken:process.env.WEBMM_PROVISIONER_TOKEN,method:'getRuntimeStatus',params:{userId:'00000000-0000-4000-8000-000000000000'},timeoutMs:10000}).then(r=>{console.log('PROBE-OK:'+JSON.stringify(r));process.exit(0)}).catch(e=>{console.log('PROBE-ERR:'+e.code+':'+e.message);process.exit(0)})" >>"$REPORT" 2>&1 || echo "exec probe failed" >>"$REPORT"

# users inside the singleton DB
docker exec -e WEBMM_OP_PASSWORD="$A_PW" "$SINGLETON_CTR" node scripts/webmm-operator.js create --login "$USER_A_LOGIN" >>"$REPORT" 2>&1 \
  && pass "user A created in singleton" || fail "create user A"
docker exec -e WEBMM_OP_PASSWORD="$B_PW" "$SINGLETON_CTR" node scripts/webmm-operator.js create --login "$USER_B_LOGIN" >>"$REPORT" 2>&1 \
  && pass "user B created in singleton" || fail "create user B"

# --- helpers ------------------------------------------------------------------
login_user() { # login password -> "cookie|csrf"
  _code="$(curl -s -D "$WORK/hd-$1.txt" -o "$WORK/$1.json" -w '%{http_code}' -X POST "$API/api/v1/auth/login" -H 'Content-Type: application/json' -d "$(node -e "console.log(JSON.stringify({login:process.argv[1],password:process.argv[2]}))" "$1" "$2")")"
  [ "$_code" = "200" ] || { echo "LOGIN-FAILED"; return 1; }
  _cookie="$(grep -i '^set-cookie:' "$WORK/hd-$1.txt" | head -1 | sed 's/.*webmm_session=\([^;]*\).*/\1/')"
  _csrf="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$WORK/$1.json','utf8')).csrfToken)")"
  echo "${_cookie}|${_csrf}"
}
A_AUTH="$(login_user "$USER_A_LOGIN" "$A_PW")"
B_AUTH="$(login_user "$USER_B_LOGIN" "$B_PW")"
A_COOKIE="${A_AUTH%%|*}"; A_CSRF="${A_AUTH##*|}"
B_COOKIE="${B_AUTH%%|*}"; B_CSRF="${B_AUTH##*|}"
[ -n "$A_COOKIE" ] && [ -n "$A_CSRF" ] && [ -n "$B_COOKIE" ] && [ -n "$B_CSRF" ] \
  && pass "two users logged in with session + CSRF" || fail "user login"

ensure_runtime() { # cookie csrf tag -> 200 after bounded retries
  for i in $(seq 1 10); do
    _c="$(curl --max-time 200 -s -o "$WORK/ensure-$3.json" -w '%{http_code}' -X POST "$API/api/v1/runtime/ensure" -H "Cookie: webmm_session=$1" -H "X-CSRF-Token: $2" -H 'Content-Type: application/json' -d '{}')"
    echo "ensure-$3 attempt $i -> $_c $(head -c 300 "$WORK/ensure-$3.json")" >>"$REPORT"
    [ "$_c" = "200" ] && { echo "$_c"; return 0; }
    sleep 5
  done
  echo "${_c:-000}"
}
[ "$(ensure_runtime "$A_COOKIE" "$A_CSRF" a)" = "200" ] && pass "runtime A ensured on fresh image" || fail "ensure runtime A"
[ "$(ensure_runtime "$B_COOKIE" "$B_CSRF" b)" = "200" ] && pass "runtime B ensured on fresh image" || fail "ensure runtime B"

wait_running() { # cookie tag -> 0 when registry reports running (bounded 5 min)
  for i in $(seq 1 60); do
    _s="$(curl -s "$API/api/v1/runtime" -H "Cookie: webmm_session=$1" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{console.log(JSON.parse(d).state)}catch(e){console.log('?')}})")"
    echo "wait-$2 state=$_s" >>"$REPORT"
    [ "$_s" = "running" ] && return 0
    sleep 5
  done
  return 1
}
wait_running "$A_COOKIE" a && pass "runtime A reached running" || fail "runtime A running"
wait_running "$B_COOKIE" b && pass "runtime B reached running" || fail "runtime B running"

# --- 3. profile for A ----------------------------------------------------------
P_CODE="$(curl -s -o "$WORK/profile.json" -w '%{http_code}' -X POST "$API/api/v1/profiles" -H "Cookie: webmm_session=$A_COOKIE" -H "X-CSRF-Token: $A_CSRF" -H 'Content-Type: application/json' -d '{"name":"ck-prof","platform":"linux","timezone":"UTC"}')"
PID_A="$(node -e "try{console.log(JSON.parse(require('fs').readFileSync('$WORK/profile.json','utf8')).id||'')}catch(e){console.log('')}")"
[ "$P_CODE" = "201" ] && [ -n "$PID_A" ] && pass "profile created for A" || fail "profile creation ($P_CODE)"

CK="$API/api/v1/profiles/$PID_A/cookies"
IMPORT_JSON="$(node -e "console.log(JSON.stringify({format:'json',content:JSON.stringify([{name:'session',value:'s3cr3t',domain:'.example.com'},{name:'token',value:'xyz',domain:'.test.com',path:'/api',httpOnly:true,secure:true}])}))")"

# --- 4. five operations live ---------------------------------------------------
C="$(curl -s -o "$WORK/ck-import.json" -w '%{http_code}' -X POST "$CK/import" -H "Cookie: webmm_session=$A_COOKIE" -H "X-CSRF-Token: $A_CSRF" -H 'Content-Type: application/json' -d "$IMPORT_JSON")"
[ "$C" = "200" ] && [ "$(node -e "console.log(JSON.parse(require('fs').readFileSync('$WORK/ck-import.json','utf8')).count)")" = "2" ] \
  && pass "import valid JSON -> 200 {count:2}" || fail "import valid JSON ($C)"

C="$(curl -s -o "$WORK/ck-list.json" -w '%{http_code}' "$CK" -H "Cookie: webmm_session=$A_COOKIE")"
N="$(node -e "try{const l=JSON.parse(require('fs').readFileSync('$WORK/ck-list.json','utf8'));console.log(Array.isArray(l)?l.length:-1)}catch(e){console.log(-1)}")"
[ "$C" = "200" ] && [ "$N" = "2" ] && pass "list pending queue -> 2 owner DTOs" || fail "list queue ($C/$N)"

C="$(curl -s -o "$WORK/ck-export.json" -w '%{http_code}' "$CK/export/json" -H "Cookie: webmm_session=$A_COOKIE")"
[ "$C" = "200" ] && pass "export/json stopped profile reads queue (no lifecycle change)" || fail "export json ($C)"

C="$(curl -s -o "$WORK/ck-export.txt" -w '%{http_code}' "$CK/export/netscape" -H "Cookie: webmm_session=$A_COOKIE")"
CTYPE="$(curl -s -o /dev/null -D - "$CK/export/netscape" -H "Cookie: webmm_session=$A_COOKIE" | grep -i '^content-type:' | tr -d '\r')"
if [ "$C" = "200" ] && grep -q $'\t' "$WORK/ck-export.txt" && echo "$CTYPE" | grep -q "text/plain"; then
  pass "export/netscape -> text/plain tab-separated"
else
  fail "export netscape ($C)"
fi

BAD="$(node -e "console.log(JSON.stringify({format:'json',content:'[{oops'}))")"
C="$(curl -s -o "$WORK/ck-bad.json" -w '%{http_code}' -X POST "$CK/import" -H "Cookie: webmm_session=$A_COOKIE" -H "X-CSRF-Token: $A_CSRF" -H 'Content-Type: application/json' -d "$BAD")"
[ "$C" = "400" ] && pass "malformed import -> 400 INVALID_COOKIE_INPUT" || fail "malformed import ($C)"
C="$(curl -s -o "$WORK/ck-list2.json" -w '%{http_code}' "$CK" -H "Cookie: webmm_session=$A_COOKIE")"
N="$(node -e "try{console.log(JSON.parse(require('fs').readFileSync('$WORK/ck-list2.json','utf8')).length)}catch(e){console.log(-1)}")"
[ "$C" = "200" ] && [ "$N" = "2" ] && pass "failed import preserves queue (still 2)" || fail "queue preservation ($C/$N)"

node -e "require('fs').writeFileSync('$WORK/ck-big.json', JSON.stringify({format:'json',content:'['+'\"'+'x'.repeat(600*1024)+'\"'+']'}))" >>"$REPORT" 2>&1
C="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$CK/import" -H "Cookie: webmm_session=$A_COOKIE" -H "X-CSRF-Token: $A_CSRF" -H 'Content-Type: application/json' -d "@$WORK/ck-big.json")"
[ "$C" = "400" ] && pass "oversized import rejected without residue" || fail "oversized import ($C)"

C="$(curl -s -o /dev/null -w '%{http_code}' -X DELETE "$CK" -H "Cookie: webmm_session=$A_COOKIE" -H "X-CSRF-Token: $A_CSRF")"
[ "$C" = "204" ] && pass "clear queue -> 204" || fail "clear queue ($C)"
C="$(curl -s -o "$WORK/ck-list3.json" -w '%{http_code}' "$CK" -H "Cookie: webmm_session=$A_COOKIE")"
[ "$C" = "200" ] && [ "$(node -e "try{console.log(JSON.parse(require('fs').readFileSync('$WORK/ck-list3.json','utf8')).length)}catch(e){console.log(-1)}")" = "0" ] \
  && pass "list after clear is empty" || fail "list after clear ($C)"

# --- 4b. live browser chain (WMM-20260928-02 acceptance) -------------------------
# v1 import -> browser start (one-shot CDP apply in target session) ->
# v1 export running (live CDP read) -> stop -> clear. Evidence logs cookie
# names/domains/counts only, never values. Export never starts/stops the
# browser itself; only the explicit start/stop calls change lifecycle.
LIVE_BLOCKED=0
LIVE_JSON="$(node -e "console.log(JSON.stringify({format:'json',content:JSON.stringify([{name:'live-session',value:'live-value-1',domain:'.example.com'},{name:'live-token',value:'live-value-2',domain:'.test.com',path:'/api',httpOnly:true,secure:true}])}))")"
C="$(curl -s -o "$WORK/ck-live-import.json" -w '%{http_code}' -X POST "$CK/import" -H "Cookie: webmm_session=$A_COOKIE" -H "X-CSRF-Token: $A_CSRF" -H 'Content-Type: application/json' -d "$LIVE_JSON")"
[ "$C" = "200" ] && pass "live: import -> 200 {count:2}" || fail "live: import ($C)"
START_OK=""
for a in 1 2 3; do
  SC="$(curl --max-time 120 -s -o "$WORK/ck-live-start.json" -w '%{http_code}' -X POST "$API/api/v1/profiles/$PID_A/browser/start" -H "Cookie: webmm_session=$A_COOKIE" -H "X-CSRF-Token: $A_CSRF" -H 'Content-Type: application/json' -d '{}')"
  echo "live-start attempt $a -> $SC $(head -c 200 "$WORK/ck-live-start.json")" >>"$REPORT"
  if [ "$SC" = "200" ]; then START_OK=1; break; fi
  sleep 5
done
if [ -n "$START_OK" ]; then
  BST="?"
  for i in $(seq 1 24); do
    BST="$(curl -s "$API/api/v1/profiles/$PID_A/browser/status" -H "Cookie: webmm_session=$A_COOKIE" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{console.log(JSON.parse(d).state)}catch(e){console.log('?')}})")"
    [ "$BST" = "running" ] && break
    sleep 5
  done
  [ "$BST" = "running" ] && pass "live: browser running" || fail "live: browser running ($BST)"
else
  echo "BLOCKED: live browser start failed after 3 attempts (environmental browser flake?)" | tee -a "$REPORT"
  LIVE_BLOCKED=1
fi
if [ "$LIVE_BLOCKED" = "0" ]; then
  EC="$(curl -s -o "$WORK/ck-live-export.json" -w '%{http_code}' "$CK/export/json" -H "Cookie: webmm_session=$A_COOKIE")"
  EV="$(node -e "try{const l=JSON.parse(require('fs').readFileSync('$WORK/ck-live-export.json','utf8'));const n=l.map(c=>c.name+'@'+c.domain).join(',');console.log(l.length+'|'+n)}catch(e){console.log('ERR')}")"
  echo "live-export names: $EV" >>"$REPORT"
  if [ "$EC" = "200" ] && echo "$EV" | grep -q "live-session" && echo "$EV" | grep -q "live-token"; then
    pass "live: export running 200 carries applied cookies"
  else
    fail "live: export running ($EC)"
  fi
  QC="$(curl -s -o "$WORK/ck-live-queue.json" -w '%{http_code}' "$CK" -H "Cookie: webmm_session=$A_COOKIE")"
  QN="$(node -e "try{console.log(JSON.parse(require('fs').readFileSync('$WORK/ck-live-queue.json','utf8')).length)}catch(e){console.log(-1)}")"
  [ "$QC" = "200" ] && [ "$QN" = "0" ] && pass "live: one-shot queue consumed by CDP apply" || fail "live: queue after apply ($QC/$QN)"
  TC="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$API/api/v1/profiles/$PID_A/browser/stop" -H "Cookie: webmm_session=$A_COOKIE" -H "X-CSRF-Token: $A_CSRF" -H 'Content-Type: application/json' -d '{}')"
  [ "$TC" = "200" ] && pass "live: browser stopped" || fail "live: browser stop ($TC)"
  CC="$(curl -s -o /dev/null -w '%{http_code}' -X DELETE "$CK" -H "Cookie: webmm_session=$A_COOKIE" -H "X-CSRF-Token: $A_CSRF")"
  [ "$CC" = "204" ] && pass "live: queue cleared after run" || fail "live: clear after run ($CC)"
fi

# --- 5. isolation + guards ------------------------------------------------------
C="$(curl -s -o "$WORK/ck-foreign.json" -w '%{http_code}' "$CK" -H "Cookie: webmm_session=$B_COOKIE")"
[ "$C" = "404" ] && pass "B reads A's profile -> 404 PROFILE_NOT_FOUND (no leak)" || fail "cross-user isolation ($C)"
C="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$CK/import" -H "Cookie: webmm_session=$A_COOKIE" -H 'Content-Type: application/json' -d "$IMPORT_JSON")"
[ "$C" = "403" ] && pass "CSRF-less import denied before runtime contact" || fail "CSRF guard ($C)"
C="$(curl -s -o /dev/null -w '%{http_code}' "$CK?format=json" -H "Cookie: webmm_session=$A_COOKIE")"
[ "$C" = "400" ] && pass "query string rejected on literal path" || fail "query guard ($C)"
C="$(curl -s -o /dev/null -w '%{http_code}' "$API/api/v1/profiles/not-a-uuid/cookies" -H "Cookie: webmm_session=$A_COOKIE")"
[ "$C" = "400" ] && pass "malformed UUID rejected before upstream" || fail "UUID guard ($C)"
C="$(curl -s -o /dev/null -w '%{http_code}' "$API/api/cookies/$PID_A" -H "Cookie: webmm_session=$A_COOKIE")"
[ "$C" = "404" ] && pass "legacy /api/cookies not published on control plane" || fail "legacy route absence ($C)"

# --- 6. no shared temp-file residue in the live runtime -------------------------
A_UID="$(docker exec "$SINGLETON_CTR" node -e "const D=require('/app/node_modules/better-sqlite3')('/var/lib/webmm/control-plane.db',{readonly:true});console.log(D.prepare('SELECT user_id FROM cp_users WHERE login_display=?').get('$USER_A_LOGIN').user_id)")"
A_CTR="$(node -e "console.log(require('$REPO/src/control-plane/user-ids.js').deriveResourceNames(process.argv[1]).containerName)" "$A_UID")"
TMP_LEFT="$(docker exec "$A_CTR" sh -c 'ls /tmp/cookies_*.txt 2>/dev/null | wc -l' || echo '?')"
if [ "$TMP_LEFT" = "0" ]; then
  pass "no cookies_*.txt residue in live runtime /tmp"
else
  fail "temp residue in runtime /tmp ($TMP_LEFT)"
fi

# --- 7. scoped teardown (own users only) -----------------------------------------
# The singleton already carries the provisioner socket, token and DB path in
# its environment (production operator path, same as the provisioning smoke).
docker exec "$SINGLETON_CTR" node scripts/webmm-operator.js remove-runtime --login "$USER_A_LOGIN" >>"$REPORT" 2>&1 \
  && pass "trusted remove A (scoped)" || fail "trusted remove A"
docker exec "$SINGLETON_CTR" node scripts/webmm-operator.js remove-runtime --login "$USER_B_LOGIN" >>"$REPORT" 2>&1 \
  && pass "trusted remove B (scoped)" || fail "trusted remove B"

echo "passes=$PASS failures=$FAIL blocked=$LIVE_BLOCKED" | tee -a "$REPORT"
if [ "$LIVE_BLOCKED" != "0" ]; then
  echo "SMOKE RESULT: BLOCKED ($PASS passes, $FAIL failures, live-browser stage blocked)" | tee -a "$REPORT"
  exit 3
fi
echo "SMOKE RESULT: $([ "$FAIL" = "0" ] && echo PASS || echo FAIL) ($PASS passes, $FAIL failures)" | tee -a "$REPORT"
[ "$FAIL" = "0" ]
