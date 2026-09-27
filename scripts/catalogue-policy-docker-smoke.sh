#!/usr/bin/env bash
# Catalogue policy Docker smoke (WMM-20260929-01 §7).
#
# Scoped control-plane-only proof on a Linux Docker host:
#   fresh control-plane image (no bind mounts except the disposable
#   operator catalogue/policy roots) serves the three literal endpoints.
#
# Proves: admin update, user filtered list, restart persistence, invalid
# update rollback, stale-write conflict, role/CSRF guards, and that a
# user-runtime-shaped container (catalogue :ro only, no policy mount)
# cannot change source/policy.
#
# Evidence is sanitized: project IDs/counts/revisions only, never manifest
# bodies, paths, tokens or cookies.
set -eu
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

BLOCKED=3
if [ "$(uname -s)" != "Linux" ]; then
  echo "BLOCKED: Linux Docker host required" >&2
  exit "$BLOCKED"
fi
command -v docker >/dev/null 2>&1 || { echo "BLOCKED: docker required" >&2; exit "$BLOCKED"; }
docker info >/dev/null 2>&1 || { echo "BLOCKED: Docker daemon unavailable" >&2; exit "$BLOCKED"; }
command -v node >/dev/null 2>&1 || { echo "BLOCKED: node required" >&2; exit "$BLOCKED"; }
command -v curl >/dev/null 2>&1 || { echo "BLOCKED: curl required" >&2; exit "$BLOCKED"; }

CP_IMAGE="${WEBMM_CP_IMAGE:-webmm/control-plane:wmm-20260929-01}"
NS="cat-smoke-$(date +%Y%m%d-%H%M%S)-$$"
WORK="$(mktemp -d /tmp/webmm-cat-smoke-XXXXXX)"
# Parent must stay traversable by the non-root container UID (10001);
# the policy subdir below is the only writable spot (777, disposable).
chmod 755 "$WORK"
CATALOGUE_DIR="$WORK/catalogue"
POLICY_DIR="$WORK/policy"
mkdir -p "$CATALOGUE_DIR/projects" "$POLICY_DIR"
chmod 700 "$WORK" "$CATALOGUE_DIR" "$POLICY_DIR"
REPORT_DIR="$REPO/.smoke-reports"
mkdir -p "$REPORT_DIR"
REPORT="$REPORT_DIR/catalogue-policy-$NS.log"
CTR="webmm-cat-smoke-$NS"
DBVOL="webmm-$NS-cat-db"
ADMIN_LOGIN="cat-admin"
ADMIN_PASSWORD=""
USER_LOGIN="cat-user"
USER_PASSWORD=""

PASS=0
FAIL=0
pass() { PASS=$((PASS+1)); echo "PASS: $1" | tee -a "$REPORT"; }
fail() { FAIL=$((FAIL+1)); echo "FAIL: $1" | tee -a "$REPORT"; }

cleanup() {
  docker rm -f "$CTR" >/dev/null 2>&1 || true
  docker volume rm -f "$DBVOL" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

{
echo "SMOKE $NS task=WMM-20260929-01 sha=$(git -C "$REPO" rev-parse HEAD 2>/dev/null || echo uncommitted)"
} > "$REPORT"

# --- 0. disposable operator catalogue -----------------------------------------
node -e "
const fs=require('fs');
const root=process.argv[1];
function proj(id,valid=true){
  const d=root+'/projects/'+id;
  fs.mkdirSync(d,{recursive:true});
  fs.writeFileSync(d+'/main.py','# entry\n');
  const m=valid
    ? {manifestFormat:'webmm-automation-project',manifestVersion:1,projectId:id,displayName:'Project '+id,version:'1.0.0',entrypoint:'main.py',timeoutSeconds:120}
    : {manifestFormat:'WRONG',manifestVersion:99,projectId:id};
  fs.writeFileSync(d+'/project.json',JSON.stringify(m));
}
proj('demo-1'); proj('demo-2'); proj('bad-1',false);
" "$CATALOGUE_DIR" >>"$REPORT" 2>&1
# Disposable host binds must stay traversable/readable by the non-root
# container UID (10001) while the container mount itself stays :ro.
chmod -R a+rX "$CATALOGUE_DIR"
chmod 777 "$POLICY_DIR"
pass "disposable operator catalogue staged (2 valid, 1 invalid)"

# --- 1. fresh control-plane image (clean build, no source mounts at run) ------
if docker image inspect "$CP_IMAGE" >/dev/null 2>&1 && [ "${WEBMM_CAT_REBUILD:-0}" != "1" ]; then
  echo "cp_image=$CP_IMAGE reused digest=$(docker image inspect "$CP_IMAGE" --format '{{.Id}}')" | tee -a "$REPORT"
else
  docker build -f "$REPO/Dockerfile.control-plane" -t "$CP_IMAGE" "$REPO" >>"$REPORT" 2>&1 \
    && pass "control-plane image built fresh: $CP_IMAGE" \
    || { fail "control-plane image build"; echo "SMOKE RESULT: FAIL ($PASS passes, $FAIL failures)" | tee -a "$REPORT"; exit 1; }
  echo "cp_image=$CP_IMAGE digest=$(docker image inspect "$CP_IMAGE" --format '{{.Id}}')" | tee -a "$REPORT"
fi

randhex() { node -e "console.log(require('crypto').randomBytes($1).toString('hex'))"; }
ADMIN_PASSWORD="$(randhex 24)"
USER_PASSWORD="$(randhex 12)$(randhex 4)"
PROV_TOKEN="$(randhex 24)"
RUNTIME_AUTH_KEY="$(randhex 32)"
SOCKET_GID="$(id -g)"
PORT="$(node -e "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")"

docker volume create "$DBVOL" >>"$REPORT" 2>&1

start_cp() {
  docker run -d --name "$CTR" \
    --label "webmm.component=control-plane" --label "webmm.managed-by=operator" --label "webmm.gateway-contract=v1" \
    --read-only --tmpfs /tmp \
    -v "$DBVOL:/var/lib/webmm" \
    -v "$CATALOGUE_DIR:/automation:ro" \
    -v "$POLICY_DIR:/var/lib/webmm/policy" \
    --user "10001:10001" --cap-drop ALL --security-opt no-new-privileges:true \
    -p "127.0.0.1:$PORT:3101" \
    -e WEBMM_CP_DB_PATH=/var/lib/webmm/control-plane.db \
    -e MULTIMANAGER_DATA_DIR=/tmp/mm-data \
    -e WEBMM_CATALOGUE_ROOT=/automation \
    -e WEBMM_CP_POLICY_PATH=/var/lib/webmm/policy/enabled-projects.txt \
    -e WEBMM_BOOTSTRAP_ADMIN_LOGIN="$ADMIN_LOGIN" \
    -e WEBMM_BOOTSTRAP_ADMIN_PASSWORD="$ADMIN_PASSWORD" \
    -e WEBMM_PROVISIONER_TOKEN="$PROV_TOKEN" \
    -e WEBMM_RUNTIME_AUTH_KEY="$RUNTIME_AUTH_KEY" \
    -e "WEBMM_CP_PUBLIC_ORIGIN=http://127.0.0.1:$PORT" \
    -e WEBMM_CP_DEV_MODE=true \
    -e NODE_ENV=production \
    "$CP_IMAGE" >>"$REPORT" 2>&1
}
start_cp
API="http://127.0.0.1:$PORT"
for i in $(seq 1 120); do curl -sf "$API/health" >/dev/null 2>&1 && break; sleep 0.5; done
curl -sf "$API/health" | grep -q '"status":"ok"' \
  && pass "control-plane healthy from clean image with catalogue/policy mounts" \
  || { fail "control-plane health"; echo "SMOKE RESULT: FAIL ($PASS passes, $FAIL failures)" | tee -a "$REPORT"; exit 1; }

login_user() {
  _code="$(curl -s -D "$WORK/hd-$1.txt" -o "$WORK/$1.json" -w '%{http_code}' -X POST "$API/api/v1/auth/login" -H 'Content-Type: application/json' -d "$(node -e "console.log(JSON.stringify({login:process.argv[1],password:process.argv[2]}))" "$1" "$2")")"
  [ "$_code" = "200" ] || { echo "LOGIN-FAILED"; return 1; }
  _cookie="$(grep -i '^set-cookie:' "$WORK/hd-$1.txt" | head -1 | sed 's/.*webmm_session=\([^;]*\).*/\1/')"
  _csrf="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$WORK/$1.json','utf8')).csrfToken)")"
  echo "${_cookie}|${_csrf}"
}
# operator user via bootstrap admin, then a normal user via operator API
ADMIN_AUTH="$(login_user "$ADMIN_LOGIN" "$ADMIN_PASSWORD")"
A_COOKIE="${ADMIN_AUTH%%|*}"; A_CSRF="${ADMIN_AUTH##*|}"
[ -n "$A_COOKIE" ] && pass "admin session established" || fail "admin login"
curl -s -o /dev/null -w '%{http_code}' -X POST "$API/api/v1/operator/users" \
  -H "Cookie: webmm_session=$A_COOKIE" -H "X-CSRF-Token: $A_CSRF" -H 'Content-Type: application/json' \
  -d "$(node -e "console.log(JSON.stringify({action:'create',login:process.argv[1],password:process.argv[2],role:'user'}))" "$USER_LOGIN" "$USER_PASSWORD")" \
  | grep -q 201 && pass "normal user created via operator path" || fail "create normal user"
USER_AUTH="$(login_user "$USER_LOGIN" "$USER_PASSWORD")"
U_COOKIE="${USER_AUTH%%|*}"; U_CSRF="${USER_AUTH##*|}"
[ -n "$U_COOKIE" ] && pass "user session established" || fail "user login"

# --- 2. admin sees all records; user sees empty before enable -----------------
C="$(curl -s -o "$WORK/op.json" -w '%{http_code}' "$API/api/v1/operator/projects" -H "Cookie: webmm_session=$A_COOKIE")"
N="$(node -e "try{console.log(JSON.parse(require('fs').readFileSync('$WORK/op.json','utf8')).projects.length)}catch(e){console.log(-1)}")"
[ "$C" = "200" ] && [ "$N" = "3" ] && pass "admin lists 3 manifest records (2 valid + 1 invalid)" || fail "admin list ($C/$N)"
if grep -q "main.py" "$WORK/op.json" || grep -q "/automation" "$WORK/op.json" || grep -q "/var/lib" "$WORK/op.json"; then
  fail "operator response leaks entrypoint/paths"
else
  pass "operator response redacted (no entrypoint/paths)"
fi
REV1="$(node -e "try{console.log(JSON.parse(require('fs').readFileSync('$WORK/op.json','utf8')).revision)}catch(e){console.log('')}")"
C="$(curl -s -o "$WORK/pub0.json" -w '%{http_code}' "$API/api/v1/projects" -H "Cookie: webmm_session=$U_COOKIE")"
[ "$C" = "200" ] && [ "$(node -e "try{console.log(JSON.parse(require('fs').readFileSync('$WORK/pub0.json','utf8')).length)}catch(e){console.log(-1)}")" = "0" ] \
  && pass "user public list empty before enable" || fail "user empty list ($C)"

# --- 3. admin enables demo-1; user sees only it --------------------------------
C="$(curl -s -o "$WORK/put1.json" -w '%{http_code}' -X PUT "$API/api/v1/operator/projects/enabled" \
  -H "Cookie: webmm_session=$A_COOKIE" -H "X-CSRF-Token: $A_CSRF" -H 'Content-Type: application/json' \
  -d '{"projectIds":["demo-1"]}')"
[ "$C" = "200" ] && pass "admin atomic enable demo-1" || fail "admin enable ($C)"
REV2="$(node -e "try{console.log(JSON.parse(require('fs').readFileSync('$WORK/put1.json','utf8')).revision)}catch(e){console.log('')}")"
C="$(curl -s -o "$WORK/pub1.json" -w '%{http_code}' "$API/api/v1/projects" -H "Cookie: webmm_session=$U_COOKIE")"
OK="$(node -e "try{const l=JSON.parse(require('fs').readFileSync('$WORK/pub1.json','utf8'));console.log(l.length===1&&l[0].projectId==='demo-1'?'yes':'no')}catch(e){console.log('no')}")"
[ "$C" = "200" ] && [ "$OK" = "yes" ] && pass "user sees only enabled demo-1" || fail "user filtered list ($C)"
if grep -q "main.py" "$WORK/pub1.json"; then fail "public DTO leaks entrypoint"; else pass "public DTO redacted"; fi

# --- 4. guards: user forbidden, CSRF-less denied, query rejected ----------------
[ "$(curl -s -o /dev/null -w '%{http_code}' "$API/api/v1/operator/projects" -H "Cookie: webmm_session=$U_COOKIE")" = "403" ] \
  && pass "user GET operator -> 403" || fail "user operator guard"
[ "$(curl -s -o /dev/null -w '%{http_code}' -X PUT "$API/api/v1/operator/projects/enabled" -H "Cookie: webmm_session=$A_COOKIE" -H 'Content-Type: application/json' -d '{"projectIds":["demo-1"]}')" = "403" ] \
  && pass "CSRF-less PUT denied" || fail "CSRF guard"
[ "$(curl -s -o /dev/null -w '%{http_code}' -X PUT "$API/api/v1/operator/projects/enabled?x=1" -H "Cookie: webmm_session=$A_COOKIE" -H "X-CSRF-Token: $A_CSRF" -H 'Content-Type: application/json' -d '{"projectIds":["demo-1"]}')" = "400" ] \
  && pass "query string rejected on PUT" || fail "query guard"

# --- 5. invalid update preserves allowlist; stale revision conflicts ------------
[ "$(curl -s -o /dev/null -w '%{http_code}' -X PUT "$API/api/v1/operator/projects/enabled" -H "Cookie: webmm_session=$A_COOKIE" -H "X-CSRF-Token: $A_CSRF" -H 'Content-Type: application/json' -d '{"projectIds":["ghost-1"]}')" = "404" ] \
  && pass "unknown project rejected" || fail "unknown project guard"
C="$(curl -s -o "$WORK/pub2.json" -w '%{http_code}' "$API/api/v1/projects" -H "Cookie: webmm_session=$U_COOKIE")"
OK="$(node -e "try{const l=JSON.parse(require('fs').readFileSync('$WORK/pub2.json','utf8'));console.log(l.length===1&&l[0].projectId==='demo-1'?'yes':'no')}catch(e){console.log('no')}")"
[ "$OK" = "yes" ] && pass "failed update preserves demo-1 allowlist" || fail "rollback ($C)"
[ "$(curl -s -o /dev/null -w '%{http_code}' -X PUT "$API/api/v1/operator/projects/enabled" -H "Cookie: webmm_session=$A_COOKIE" -H "X-CSRF-Token: $A_CSRF" -H "If-Match: stale-revision" -H 'Content-Type: application/json' -d '{"projectIds":["demo-2"]}')" = "409" ] \
  && pass "stale If-Match -> 409 POLICY_CONFLICT" || fail "stale conflict guard"

# --- 6. restart persistence ------------------------------------------------------
docker stop "$CTR" >>"$REPORT" 2>&1
docker start "$CTR" >>"$REPORT" 2>&1
for i in $(seq 1 120); do curl -sf "$API/health" >/dev/null 2>&1 && break; sleep 0.5; done
ADMIN_AUTH="$(login_user "$ADMIN_LOGIN" "$ADMIN_PASSWORD")"
A_COOKIE="${ADMIN_AUTH%%|*}"; A_CSRF="${ADMIN_AUTH##*|}"
USER_AUTH="$(login_user "$USER_LOGIN" "$USER_PASSWORD")"
U_COOKIE="${USER_AUTH%%|*}"; U_CSRF="${USER_AUTH##*|}"
C="$(curl -s -o "$WORK/pub3.json" -w '%{http_code}' "$API/api/v1/projects" -H "Cookie: webmm_session=$U_COOKIE")"
OK="$(node -e "try{const l=JSON.parse(require('fs').readFileSync('$WORK/pub3.json','utf8'));console.log(l.length===1&&l[0].projectId==='demo-1'?'yes':'no')}catch(e){console.log('no')}")"
[ "$C" = "200" ] && [ "$OK" = "yes" ] && pass "allowlist survives control-plane restart" || fail "restart persistence ($C)"

# --- 7. user-runtime shape: :ro source unwritable, policy absent -----------------
if docker run --rm -v "$CATALOGUE_DIR:/automation:ro" --entrypoint sh "$CP_IMAGE" -c 'touch /automation/evil 2>/dev/null && echo WRITABLE || echo READONLY; test -e /var/lib/webmm/policy/enabled-projects.txt && echo POLICY_PRESENT || echo POLICY_ABSENT' >"$WORK/ro.txt" 2>>"$REPORT"; then
  grep -q READONLY "$WORK/ro.txt" && pass "catalogue source is read-only in runtime shape" || fail "catalogue writability"
  grep -q POLICY_ABSENT "$WORK/ro.txt" && pass "policy root absent from runtime shape" || fail "policy isolation"
else
  fail "runtime-shape probe container"
fi

echo "passes=$PASS failures=$FAIL" | tee -a "$REPORT"
echo "SMOKE RESULT: $([ "$FAIL" = "0" ] && echo PASS || echo FAIL) ($PASS passes, $FAIL failures)" | tee -a "$REPORT"
[ "$FAIL" = "0" ]
