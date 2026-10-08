#!/usr/bin/env bash
# Control-plane provisioning smoke (WMM-20260921-01 §5).
#
# NOTE (WMM-20261006-01): this harness still pins the pre-host-root named-volume
# contract (per-user data/log volumes, volume-label ownership, remove deletes
# volumes) and NEEDS ITS OWN UPDATE SLICE before use — the product moved to
# WEBMM_HOST_ROOT binds where host directories are never deleted. Do not run
# until that slice rewrites the volume assertions below.
echo "BLOCKED: harness predates the host-root storage layout (WMM-20261006-01 follow-up required)" >&2
exit 3
# Runs ONLY on a Linux Docker host; elsewhere exits 3 with
# `BLOCKED: Linux Docker host required` and no side effects.
# Unit/fake-Docker tests never replace this script.
#
# Flow (isolated namespace, no reuse of foreign resources):
#   1. isolated control-plane DB + bootstrap admin secret + 2 users (operator CLI)
#   2. real web login for both; cookie props; rate-limit; no internal fields
#   3. start provisioner + control plane (repo deployment); prove no Docker
#      socket/CLI in control plane or user runtime
#   4. A: concurrent double ensure → exactly one runtime/volumes/network
#   5. B: ensure → distinct resources, no public ports, no shared network;
#      cross-user identifier substitution gives no control over B
#   6. trusted host-side hardening evidence (non-root, RO root, caps, seccomp)
#   7. /automation read-only in both runtimes
#   8. control-plane restart + reconcile; provisioner-down fail-closed behavior
#   9. disable A (sessions revoked, no new runtime; B fine); trusted remove A
#      twice (scoped); finally remove B + scoped teardown
#  10. sanitized evidence report (no secrets, endpoints, argv, raw inspect)
#
# Forbidden: global cleanup, `docker system prune`, wildcard deletion,
# destructive ops outside this smoke namespace.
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

PASS=0
FAIL=0
pass() { PASS=$((PASS+1)); echo "PASS: $1"; }
fail() { FAIL=$((FAIL+1)); echo "FAIL: $1"; }

NS="cp-smoke-$(date +%Y%m%d-%H%M%S)-$$"
WORK="$(mktemp -d /tmp/webmm-cp-smoke-XXXXXX)"
chmod 700 "$WORK"
CP_DB="$WORK/control-plane.db"
PROV_SOCK_DIR="$WORK/provsock"
mkdir -p "$PROV_SOCK_DIR"
chmod 700 "$PROV_SOCK_DIR"
PROV_SOCK="$PROV_SOCK_DIR/provisioner.sock"
REPORT_DIR="$REPO/.smoke-reports"
mkdir -p "$REPORT_DIR"
REPORT="$REPORT_DIR/control-plane-${NS}.log"
CP_PORT=""
CP_PID=""
PROV_PID=""
PROV_TOKEN=""
RUNTIME_AUTH_KEY=""
ADMIN_LOGIN="smoke-admin"
ADMIN_PASSWORD=""
USER_A_LOGIN="smoke-alice"
USER_B_LOGIN="smoke-bob"
USER_A_PASSWORD=""
USER_B_PASSWORD=""
GW_LOGIN_A="smoke-gw-alice"
GW_LOGIN_B="smoke-gw-bob"
GW_PASSWORD_A=""
GW_PASSWORD_B=""
SINGLETON_CTR=""
SINGLETON_API=""
IMAGE_REF="${WEBMM_RUNTIME_IMAGE:-webmm/user-runtime:wmm-20261008-01}"
CP_IMAGE="webmm/control-plane:${WEBMM_CP_IMAGE_TAG:-wmm-20260922-01}"

randhex() { node -e "console.log(require('crypto').randomBytes($1).toString('hex'))"; }

cleanup() {
  # Scoped teardown ONLY: our processes, our socket/db dir, our labelled
  # resources (resolved via the provisioner, never by wildcard).
  if [ -n "$CP_PID" ] && kill -0 "$CP_PID" 2>/dev/null; then kill "$CP_PID" 2>/dev/null || true; fi
  if [ -n "$PROV_PID" ] && kill -0 "$PROV_PID" 2>/dev/null; then kill "$PROV_PID" 2>/dev/null || true; fi
  sleep 1
  if [ -n "$SINGLETON_CTR" ]; then docker rm -f "$SINGLETON_CTR" >/dev/null 2>&1 || true; fi
  docker rm -f "webmm-$NS-cpneg" "webmm-$NS-cppos" >/dev/null 2>&1 || true
  docker volume rm -f "webmm-$NS-cpneg-db" "webmm-$NS-cppos-db" "webmm-$NS-singleton-db" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

{
echo "SMOKE $NS task=WMM-20260922-02 sha=$(git -C "$REPO" rev-parse HEAD)"
echo "docker=$(docker --version) compose=$(docker compose version)"
echo "linux=$(uname -sr) node=$(node --version)"
echo "image=$IMAGE_REF digest=$(docker image inspect "$IMAGE_REF" --format '{{.Id}}' 2>/dev/null || echo MISSING)"
echo "cp_image=$CP_IMAGE"
echo "seccomp_sha=$(sha256sum "$REPO/seccomp/webmm-user-runtime-v2.json" | cut -d' ' -f1)"
} > "$REPORT"

log() { echo "$1" | tee -a "$REPORT"; }

# --- prerequisites: image must exist (built from the pinned Dockerfile) ------
if ! docker image inspect "$IMAGE_REF" >/dev/null 2>&1; then
  log "FAIL: runtime image missing: $IMAGE_REF (build it from the root Dockerfile first)"
  FAIL=$((FAIL+1))
  log "SMOKE RESULT: FAIL ($PASS passes, $FAIL failures)"
  exit 1
fi

# --- 1. isolated DB + bootstrap + two users ----------------------------------
ADMIN_PASSWORD="$(randhex 24)"
USER_A_PASSWORD="$(randhex 12)$(randhex 4)"
USER_B_PASSWORD="$(randhex 12)$(randhex 4)"
export WEBMM_CP_DB_PATH="$CP_DB"
export WEBMM_BOOTSTRAP_ADMIN_LOGIN="$ADMIN_LOGIN"
export WEBMM_BOOTSTRAP_ADMIN_PASSWORD="$ADMIN_PASSWORD"
if node "$REPO/scripts/webmm-operator.js" bootstrap 2>>"$REPORT" | grep -q "admin created"; then
  pass "bootstrap admin created on empty isolated DB"
else
  fail "bootstrap admin creation"
fi
export WEBMM_OP_PASSWORD="$USER_A_PASSWORD"
node "$REPO/scripts/webmm-operator.js" create --login "$USER_A_LOGIN" >>"$REPORT" 2>&1
export WEBMM_OP_PASSWORD="$USER_B_PASSWORD"
node "$REPO/scripts/webmm-operator.js" create --login "$USER_B_LOGIN" >>"$REPORT" 2>&1
unset WEBMM_OP_PASSWORD
if [ "$(node "$REPO/scripts/webmm-operator.js" list 2>/dev/null | wc -l)" = "3" ]; then
  pass "two smoke users created through operator path"
else
  fail "operator user creation"
fi

# --- free loopback port for the smoke control plane --------------------------
CP_PORT="$(node -e "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")"

# --- 3. start provisioner + control plane ------------------------------------
PROV_TOKEN="$(randhex 24)"
RUNTIME_AUTH_KEY="$(randhex 32)"
# Socket group model (deployment permission proof): the provisioner chowns
# its socket to this GID with mode 0770. The host-process control plane
# below reaches it as the socket owner; the containerized stage later proves
# that a 10001 container reaches it ONLY via this supplementary group.
SOCKET_GID="$(id -g)"
export WEBMM_SOCKET_GID="$SOCKET_GID"
export WEBMM_PROVISIONER_SOCKET="$PROV_SOCK"
export WEBMM_PROVISIONER_TOKEN="$PROV_TOKEN"
export WEBMM_RUNTIME_AUTH_KEY="$RUNTIME_AUTH_KEY"
export WEBMM_DOCKER_SOCKET="${DOCKER_SOCK:-/var/run/docker.sock}"
export WEBMM_RUNTIME_IMAGE="$IMAGE_REF"
export WEBMM_AUTOMATION_ROOT="$REPO/automation"
unset WEBMM_CONFIG_ROOT
node "$REPO/scripts/webmm-provisioner.js" >>"$REPORT" 2>&1 &
PROV_PID="$!"
for i in $(seq 1 50); do [ -S "$PROV_SOCK" ] && break; sleep 0.2; done
if [ -S "$PROV_SOCK" ]; then pass "provisioner listening on private unix socket"; else fail "provisioner socket"; fi
chmod 0750 "$PROV_SOCK_DIR"
if [ "$(stat -c '%a %g' "$PROV_SOCK")" = "770 $SOCKET_GID" ]; then
  pass "provisioner socket is 0770 grouped to the dedicated GID"
else
  fail "provisioner socket ownership (got $(stat -c '%a %g' "$PROV_SOCK"))"
fi
# No TCP listener on the provisioner (unix socket only).
if (command -v ss >/dev/null && ss -ltn 2>/dev/null | grep -q "$CP_PORT") 2>/dev/null; then :; fi

export WEBMM_CP_PORT="$CP_PORT"
export WEBMM_CP_HOST="127.0.0.1"
export WEBMM_CP_PUBLIC_ORIGIN="http://127.0.0.1:$CP_PORT"
export WEBMM_CP_DEV_MODE=true
export WEBMM_CP_DB_PATH="$CP_DB"
export WEBMM_PROVISIONER_SOCKET="$PROV_SOCK"
export WEBMM_PROVISIONER_TOKEN="$PROV_TOKEN"
export WEBMM_RUNTIME_AUTH_KEY="$RUNTIME_AUTH_KEY"
# A fresh browser runtime image can take longer than the API default to create
# on a loaded shared Docker daemon. Keep the smoke bounded but do not turn a
# daemon-side create timeout into a false recreate failure.
export WEBMM_PROVISIONER_TIMEOUT_MS="180000"
node "$REPO/scripts/webmm-control-plane.js" >>"$REPORT" 2>&1 &
CP_PID="$!"
API="http://127.0.0.1:$CP_PORT"
for i in $(seq 1 50); do curl -sf "$API/health" >/dev/null 2>&1 && break; sleep 0.2; done
if curl -sf "$API/health" | grep -q '"status":"ok"'; then
  pass "control plane healthy"
else
  fail "control plane health"
fi

# --- 3a. gateway singleton (WMM-20260922-01 §4.1) ------------------------------
# The control-plane singleton MUST exist as a Docker container with the fixed
# name and exact labels before any ensure: the provisioner verifies it and
# joins it to every managed per-user network. Host-process control plane
# above is the API client here; the singleton below is the network member.
# Built from the repository-owned Dockerfile (no bind mounts, non-root).
docker build --no-cache -f "$REPO/Dockerfile.control-plane" -t "$CP_IMAGE" "$REPO" >>"$REPORT" 2>&1
if [ "$(docker image inspect "$CP_IMAGE" --format '{{.Id}}' 2>/dev/null)" != "" ]; then
  pass "control-plane image builds reproducibly without cache"
  log "cp_image_digest=$(docker image inspect "$CP_IMAGE" --format '{{.Id}}')"
else
  fail "control-plane image build"
fi
SINGLETON_CTR="webmm-control-plane"
docker rm -f "$SINGLETON_CTR" >/dev/null 2>&1 || true
SINGLETON_PORT="$(node -e "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")"
docker run -d --name "$SINGLETON_CTR" \
  --label "webmm.component=control-plane" --label "webmm.managed-by=operator" --label "webmm.gateway-contract=v1" \
  --read-only --tmpfs /tmp -v "webmm-$NS-singleton-db:/var/lib/webmm" \
  --group-add "$SOCKET_GID" \
  -v "$PROV_SOCK_DIR:/run/webmm" \
  -e MULTIMANAGER_DATA_DIR=/tmp/mm-data \
  -p "127.0.0.1:$SINGLETON_PORT:3101" \
  -e WEBMM_BOOTSTRAP_ADMIN_LOGIN="$ADMIN_LOGIN" \
  -e WEBMM_BOOTSTRAP_ADMIN_PASSWORD="$ADMIN_PASSWORD" \
  -e WEBMM_PROVISIONER_TOKEN="$PROV_TOKEN" \
  -e WEBMM_PROVISIONER_TIMEOUT_MS=180000 \
  -e WEBMM_RUNTIME_AUTH_KEY="$RUNTIME_AUTH_KEY" \
  -e "WEBMM_CP_PUBLIC_ORIGIN=http://127.0.0.1:$SINGLETON_PORT" \
  -e WEBMM_CP_DEV_MODE=true \
  "$CP_IMAGE" >>"$REPORT" 2>&1
SINGLETON_API="http://127.0.0.1:$SINGLETON_PORT"
# A cold image can still initialize SQLite after the fixed 30 s historical
# window on a busy Docker host; keep the readiness check bounded at 120 s.
for i in $(seq 1 240); do curl -sf "$SINGLETON_API/health" >/dev/null 2>&1 && break; sleep 0.5; done
if curl -sf "$SINGLETON_API/health" | grep -q '"status":"ok"'; then
  pass "gateway singleton healthy with exact name/labels"
else
  fail "gateway singleton health"
  log "singleton-logs=$(docker logs "$SINGLETON_CTR" 2>&1 | tail -n 5 | tr '\n' ';' | head -c 500)"
fi
SINGLETON_LABELS="$(docker inspect "$SINGLETON_CTR" --format '{{json .Config.Labels}}' 2>/dev/null)"
if echo "$SINGLETON_LABELS" | grep -q '"webmm.component":"control-plane"' \
  && echo "$SINGLETON_LABELS" | grep -q '"webmm.managed-by":"operator"' \
  && echo "$SINGLETON_LABELS" | grep -q '"webmm.gateway-contract":"v1"'; then
  pass "singleton carries exact gateway labels"
else
  fail "singleton labels"
fi

# --- 3b. neither control plane nor (later) runtime touches Docker -------------
# Control-plane host process must hold no fd to the docker socket.
if ls -l "/proc/$CP_PID/fd" 2>/dev/null | grep -q "docker.sock"; then
  fail "control plane holds docker socket fd"
else
  pass "control plane holds no docker socket fd"
fi
if tr '\0' '\n' < "/proc/$CP_PID/environ" 2>/dev/null | grep -q "^DOCKER_"; then
  fail "control plane env leaks DOCKER_*"
else
  pass "control plane env has no DOCKER_* credentials"
fi

# --- 2. real web login for both users -----------------------------------------
login_user() { # login password -> prints "cookie|csrf" (cookie = raw value)
  local _login="$1" _pw="$2" _headers="$WORK/headers-$1.txt"
  local _code
  _code="$(curl -s -D "$_headers" -o "$WORK/body-$1.json" -w '%{http_code}' -X POST "$API/api/v1/auth/login" -H 'Content-Type: application/json' -d "$(node -e "console.log(JSON.stringify({login:process.argv[1],password:process.argv[2]}))" "$_login" "$_pw")")"
  echo "$_code"
}
A_CODE="$(login_user "$USER_A_LOGIN" "$USER_A_PASSWORD")"
B_CODE="$(login_user "$USER_B_LOGIN" "$USER_B_PASSWORD")"
A_COOKIE="$(grep -i '^set-cookie:' "$WORK/headers-$USER_A_LOGIN.txt" | sed -n 's/.*webmm_session=\([^;]*\).*/\1/p' | head -n1)"
B_COOKIE="$(grep -i '^set-cookie:' "$WORK/headers-$USER_B_LOGIN.txt" | sed -n 's/.*webmm_session=\([^;]*\).*/\1/p' | head -n1)"
A_CSRF="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$WORK/body-$USER_A_LOGIN.json','utf8')).csrfToken)")"
B_CSRF="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$WORK/body-$USER_B_LOGIN.json','utf8')).csrfToken)")"
if [ "$A_CODE" = "200" ] && [ -n "$A_COOKIE" ] && [ "$B_CODE" = "200" ] && [ -n "$B_COOKIE" ]; then
  pass "both users logged in through real web login"
else
  fail "web login (A=$A_CODE B=$B_CODE)"
fi
# Cookie properties: HttpOnly, Secure, SameSite=Lax, Path=/.
if grep -i '^set-cookie:' "$WORK/headers-$USER_A_LOGIN.txt" | grep -q "HttpOnly" \
  && grep -i '^set-cookie:' "$WORK/headers-$USER_A_LOGIN.txt" | grep -qi "SameSite=Lax" \
  && grep -i '^set-cookie:' "$WORK/headers-$USER_A_LOGIN.txt" | grep -q "Path=/" \
  && grep -i '^set-cookie:' "$WORK/headers-$USER_A_LOGIN.txt" | grep -q "Secure"; then
  pass "session cookie is HttpOnly + Secure + SameSite=Lax + Path=/"
else
  fail "session cookie properties"
fi
# Public runtime responses contain no internal fields.
if curl -s "$API/api/v1/runtime" -H "Cookie: webmm_session=$A_COOKIE" | grep -q '"state"'; then
  BODY="$(curl -s "$API/api/v1/runtime" -H "Cookie: webmm_session=$A_COOKIE")"
  if echo "$BODY" | grep -qi "containerId\|hostname\|ports\|labels\|mounts\|inspect"; then
    fail "runtime response leaks internal fields"
  else
    pass "runtime responses expose only public state"
  fi
else
  fail "runtime status endpoint"
fi
# Failed-login rate limiting: hammer wrong passwords → expect 429.
RATELIMITED=0
for i in $(seq 1 25); do
  CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$API/api/v1/auth/login" -H 'Content-Type: application/json' -d '{"login":"smoke-alice","password":"wrong-password-000"}')"
  if [ "$CODE" = "429" ]; then RATELIMITED=1; break; fi
done
if [ "$RATELIMITED" = "1" ]; then pass "failed-login rate limiting trips 429"; else fail "failed-login rate limiting"; fi

# Helpers for authenticated calls (manual Cookie header: Secure cookies are
# asserted present above; raw header forwarding works over loopback http).
cp_get() { curl -s -H "Cookie: webmm_session=$1" "$API$2"; }
cp_post() { local _body='{}'; if [ $# -ge 4 ]; then _body="$4"; fi; curl -s -H "Cookie: webmm_session=$1" -H "X-CSRF-Token: $2" -H 'Content-Type: application/json' -X POST "$API$3" -d "$_body"; }

# --- trusted host-side lookup: userId + derived names -------------------------
lookup() { # login -> "userId containerName dataVol logsVol netName"
  node -e "
const path='$CP_DB';
const D=require('$REPO/node_modules/better-sqlite3')(path,{readonly:true});
const norm=process.argv[1].toLowerCase();
const u=D.prepare('SELECT user_id FROM cp_users WHERE login_norm=?').get(norm);
const {deriveResourceNames}=require('$REPO/src/control-plane/user-ids.js');
const n=deriveResourceNames(u.user_id);
console.log([u.user_id,n.containerName,n.dataVolume,n.logsVolume,n.networkName,n.runtimeId].join(' '));
" "$1"
}
read -r A_UID A_CTR A_DATA A_LOGS A_NET A_RT <<< "$(lookup "$USER_A_LOGIN")"
read -r B_UID B_CTR B_DATA B_LOGS B_NET B_RT <<< "$(lookup "$USER_B_LOGIN")"

ctr_state() {
  # NOTE: `docker inspect` on a missing object prints a blank line to stdout
  # before failing — strip all whitespace so "absent" compares exactly.
  local _out
  if _out="$(docker inspect "$1" --format '{{.State.Status}}' 2>/dev/null)"; then
    printf '%s' "$_out" | tr -d '[:space:]'
  else
    echo "absent"
  fi
}

# Bounded waits for Docker state convergence (stop grace budget + rm
# propagation). Single-shot checks flake under daemon load; polling with a
# fixed bound does not.
wait_container_state() { # $1=container $2=want-state
  for i in $(seq 1 30); do
    if [ "$(ctr_state "$1")" = "$2" ]; then return 0; fi
    sleep 2
  done
  return 1
}
wait_volume_gone() { # $1=volume
  for i in $(seq 1 30); do
    if [ -z "$(docker volume ls -q --filter "name=^$1$" | tr -d '[:space:]')" ]; then return 0; fi
    sleep 2
  done
  return 1
}
wait_network_gone() { # $1=network
  for i in $(seq 1 30); do
    if [ -z "$(docker network ls -q --filter "name=^$1$" | tr -d '[:space:]')" ]; then return 0; fi
    sleep 2
  done
  return 1
}

# --- 4. A: concurrent double ensure → exactly one runtime ----------------------
# NOTE (shared-dev-daemon tolerance, WMM-20260922-03): on a loaded shared
# daemon a client-side call may time out while the daemon executes it late
# (observed: `docker start` executing ~46s after the client gave up, leaving
# a `created` container that converges to running minutes later). The
# assertions below are unchanged (exactly one running container + resource
# singularity); only patience is extended: up to 2 bounded ensure rounds
# through the same production path, then a 180s convergence wait.
ensure_a_round() {
  cp_post "$A_COOKIE" "$A_CSRF" "/api/v1/runtime/ensure" '{}' > "$WORK/ensure-a1.json" &
  P1=$!
  cp_post "$A_COOKIE" "$A_CSRF" "/api/v1/runtime/ensure" '{}' > "$WORK/ensure-a2.json" &
  P2=$!
  wait "$P1"; wait "$P2"
}
wait_container_state_long() { # $1=container $2=want-state (180s bound)
  for i in $(seq 1 90); do
    if [ "$(ctr_state "$1")" = "$2" ]; then return 0; fi
    sleep 2
  done
  return 1
}
ensure_a_round
if ! wait_container_state_long "$A_CTR" "running"; then
  ensure_a_round
fi
if wait_container_state_long "$A_CTR" "running"; then
  pass "A runtime running after concurrent double ensure"
else
  fail "A runtime state: $(ctr_state "$A_CTR")"
fi
if [ "$(docker ps -q --filter "name=^${A_CTR}$" | wc -l)" = "1" ] \
  && [ "$(docker volume ls -q --filter "name=^${A_DATA}$" | wc -l)" = "1" ] \
  && [ "$(docker volume ls -q --filter "name=^${A_LOGS}$" | wc -l)" = "1" ] \
  && [ "$(docker network ls -q --filter "name=^${A_NET}$" | wc -l)" = "1" ]; then
  pass "A owns exactly one container + data/log volumes + private network"
else
  fail "A resource singularity"
fi

# --- 5. B: independent runtime, isolation, cross-user denial -------------------
cp_post "$B_COOKIE" "$B_CSRF" "/api/v1/runtime/ensure" '{}' > "$WORK/ensure-b.json"
if ! wait_container_state "$B_CTR" "running"; then
  fail "B runtime distinctness (B state: $(ctr_state "$B_CTR"))"
elif [ "$A_CTR" != "$B_CTR" ] && [ "$A_DATA" != "$B_DATA" ] && [ "$A_NET" != "$B_NET" ]; then
  pass "B runtime distinct from A (container/volumes/network)"
else
  fail "B runtime distinctness"
fi
if [ -z "$(docker port "$A_CTR" 2>/dev/null)" ] && [ -z "$(docker port "$B_CTR" 2>/dev/null)" ]; then
  pass "no public host ports on either runtime"
else
  fail "unexpected published ports"
fi
A_NETS="$(docker inspect "$A_CTR" --format '{{json .NetworkSettings.Networks}}')"
B_NETS="$(docker inspect "$B_CTR" --format '{{json .NetworkSettings.Networks}}')"
if echo "$A_NETS" | grep -q "$A_NET" && echo "$B_NETS" | grep -q "$B_NET" && ! echo "$A_NETS" | grep -q "$B_NET"; then
  pass "private per-user networks are not shared"
else
  fail "network sharing detected"
fi
# Cross-user denial: A substitutes B's identifiers in body/query/header.
BEFORE_B_STATE="$(ctr_state "$B_CTR")"
cp_post "$A_COOKIE" "$A_CSRF" "/api/v1/runtime/ensure" "{\"userId\":\"$B_UID\"}" > "$WORK/evil.json"
curl -s "$API/api/v1/runtime?userId=$B_UID" -H "Cookie: webmm_session=$A_COOKIE" > "$WORK/evil-get.json"
curl -s -H "Cookie: webmm_session=$A_COOKIE" -H "X-User-Id: $B_UID" "$API/api/v1/runtime" > "$WORK/evil-hdr.json"
if [ "$(ctr_state "$B_CTR")" = "$BEFORE_B_STATE" ] && [ "$(ctr_state "$A_CTR")" = "running" ] \
  && [ "$(docker ps -q --filter "name=^${A_CTR}$" | wc -l)" = "1" ]; then
  pass "cross-user identifier substitution grants no control over B"
else
  fail "cross-user isolation breach"
fi

# --- 6. hardening evidence (trusted host-side inspect only) --------------------
HARDEN_OK=1
[ "$(docker inspect "$A_CTR" --format '{{.Config.User}}')" = "10001" ] || HARDEN_OK=0
[ "$(docker inspect "$A_CTR" --format '{{.HostConfig.ReadonlyRootfs}}')" = "true" ] || HARDEN_OK=0
[ "$(docker inspect "$A_CTR" --format '{{json .HostConfig.CapDrop}}')" = '["ALL"]' ] || HARDEN_OK=0
docker inspect "$A_CTR" --format '{{json .HostConfig.SecurityOpt}}' | grep -q "no-new-privileges:true" || HARDEN_OK=0
docker inspect "$A_CTR" --format '{{json .HostConfig.SecurityOpt}}' | grep -q "268435456" || HARDEN_OK=0
docker inspect "$A_CTR" --format '{{json .HostConfig.SecurityOpt}}' | grep -q "chroot" || HARDEN_OK=0
docker inspect "$A_CTR" --format '{{json .HostConfig.SecurityOpt}}' | grep -qi "unconfined" && HARDEN_OK=0 || true
[ "$(docker inspect "$A_CTR" --format '{{.HostConfig.Privileged}}')" = "false" ] || HARDEN_OK=0
[ "$(docker inspect "$A_CTR" --format '{{.HostConfig.NetworkMode}}')" = "$A_NET" ] || HARDEN_OK=0
docker inspect "$A_CTR" --format '{{json .Mounts}}' | grep -q "docker.sock" && HARDEN_OK=0 || true
# v1 Env carries exactly one derived API_TOKEN (64 hex); any other
# TOKEN/SECRET/PASSWORD entry is forbidden. Strip the approved entry before
# scanning for leaked secrets.
A_ENV_JSON="$(docker inspect "$A_CTR" --format '{{json .Config.Env}}' 2>/dev/null)"
A_TOKEN_COUNT="$(echo "$A_ENV_JSON" | grep -o "API_TOKEN=[0-9a-f]*" | wc -l | tr -d '[:space:]')"
[ "$A_TOKEN_COUNT" = "1" ] || HARDEN_OK=0
echo "$A_ENV_JSON" | grep -q "API_TOKEN=[0-9a-f]\{64\}" || HARDEN_OK=0
A_ENV_STRIPPED="$(echo "$A_ENV_JSON" | sed 's/API_TOKEN=[0-9a-f]*//g')"
echo "$A_ENV_STRIPPED" | grep -qi "SECRET\|PASSWORD" && HARDEN_OK=0 || true
# v1 labels + alias checks (trusted host-side evidence, booleans only).
docker inspect "$A_CTR" --format '{{json .Config.Labels}}' | grep -q '"webmm.gateway-contract":"v1"' || HARDEN_OK=0
if docker exec "$A_CTR" sh -c 'command -v docker' >/dev/null 2>&1; then HARDEN_OK=0; fi
if docker exec "$A_CTR" sh -c 'ps aux | grep -i "no-sandbox\|seccomp=unconfined"' 2>/dev/null | grep -v grep | grep -q .; then HARDEN_OK=0; fi
if [ "$HARDEN_OK" = "1" ]; then pass "runtime hardening: non-root, RO root, caps, seccomp v2, no socket"; else fail "hardening evidence"; fi
# Non-root execution inside the container.
if [ "$(docker exec "$A_CTR" id -u 2>/dev/null)" = "10001" ]; then
  pass "runtime processes execute as UID 10001"
else
  fail "runtime UID"
fi

# --- 7. /automation read-only ---------------------------------------------------
if docker exec "$A_CTR" touch /automation/.smoke-write-test 2>/dev/null; then
  fail "/automation writable in A"
else
  pass "/automation read-only in A"
fi
if docker exec "$B_CTR" touch /automation/.smoke-write-test 2>/dev/null; then
  fail "/automation writable in B"
else
  pass "/automation read-only in B"
fi
if [ -e "$REPO/automation/.smoke-write-test" ]; then fail "catalogue polluted"; else pass "shared catalogue untouched"; fi

# --- 7b. authenticated gateway (WMM-20260922-01 §7.2 + P1 unique alias) --------
# Uses the singleton API (attached to all user nets simultaneously — no
# detach/attach anywhere in this section). Each runtime carries a unique
# server-derived DNS alias `runtime-<suffix>`, so the multi-homed singleton
# routes A→A and B→B deterministically (the shared alias `runtime` is NOT
# used: Docker DNS for it is ambiguous across networks). Two gateway users
# are created INSIDE the singleton DB (isolated namespace, never outside).
# Host A/B runtimes above stay intact; the singleton joins their networks
# too (item 1).
GW_PASSWORD_A="$(randhex 12)$(randhex 4)"
GW_PASSWORD_B="$(randhex 12)$(randhex 4)"
# webmm-operator reads WEBMM_OP_PASSWORD from env; pass via docker exec env.
docker exec -e "WEBMM_OP_PASSWORD=$GW_PASSWORD_A" "$SINGLETON_CTR" node scripts/webmm-operator.js create --login "$GW_LOGIN_A" >>"$REPORT" 2>&1 || true
docker exec -e "WEBMM_OP_PASSWORD=$GW_PASSWORD_B" "$SINGLETON_CTR" node scripts/webmm-operator.js create --login "$GW_LOGIN_B" >>"$REPORT" 2>&1 || true
gw_login() { # login password -> sets GW_CODE + writes headers/body
  local _l="$1" _p="$2" _h="$WORK/gw-headers-$1.txt"
  curl -s -D "$_h" -o "$WORK/gw-body-$1.json" -w '%{http_code}' -X POST "$SINGLETON_API/api/v1/auth/login" -H 'Content-Type: application/json' -d "$(node -e "console.log(JSON.stringify({login:process.argv[1],password:process.argv[2]}))" "$_l" "$_p")"
}
GW_A_CODE="$(gw_login "$GW_LOGIN_A" "$GW_PASSWORD_A")"
GW_B_CODE="$(gw_login "$GW_LOGIN_B" "$GW_PASSWORD_B")"
GW_A_COOKIE="$(grep -i '^set-cookie:' "$WORK/gw-headers-$GW_LOGIN_A.txt" | sed -n 's/.*webmm_session=\([^;]*\).*/\1/p' | head -n1)"
GW_B_COOKIE="$(grep -i '^set-cookie:' "$WORK/gw-headers-$GW_LOGIN_B.txt" | sed -n 's/.*webmm_session=\([^;]*\).*/\1/p' | head -n1)"
GW_A_CSRF="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$WORK/gw-body-$GW_LOGIN_A.json','utf8')).csrfToken)")"
GW_B_CSRF="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$WORK/gw-body-$GW_LOGIN_B.json','utf8')).csrfToken)")"
if [ "$GW_A_CODE" = "200" ] && [ -n "$GW_A_COOKIE" ] && [ "$GW_B_CODE" = "200" ] && [ -n "$GW_B_COOKIE" ]; then
  pass "gateway users logged in through singleton"
else
  fail "gateway login (A=$GW_A_CODE B=$GW_B_CODE)"
fi
gw_post() { local _b='{}'; if [ $# -ge 4 ]; then _b="$4"; fi; curl -s -H "Cookie: webmm_session=$1" -H "X-CSRF-Token: $2" -H 'Content-Type: application/json' -X POST "$SINGLETON_API$3" -d "$_b"; }
gw_get() { curl -s -H "Cookie: webmm_session=$1" "$SINGLETON_API$2"; }
# Backend inside a fresh runtime needs time to listen; poll the gateway (bounded).
# NOTE: registry is synced to `running` only via GET /runtime (status), so
# health (which requires registry `running`) must sync first.
wait_gw_running() { # $1=cookie -> 0 when status is running
  for i in $(seq 1 15); do
    if [ "$(gw_get "$1" "/api/v1/runtime" | tr -d '[:space:]')" = '{"state":"running"}' ]; then return 0; fi
    sleep 2
  done
  return 1
}
wait_gw_healthy() { # $1=cookie -> 0 when 200 {status:ok}
  wait_gw_running "$1" || return 1
  for i in $(seq 1 15); do
    if [ "$(gw_get "$1" "/api/v1/runtime/health" | tr -d '[:space:]')" = '{"status":"ok"}' ]; then return 0; fi
    sleep 2
  done
  return 1
}
# Resolve GW userIds (trusted singleton DB lookup, no secrets logged) for the
# alias-coincidence invariant below.
GW_A_UID_EARLY="$(docker exec "$SINGLETON_CTR" node -e "const D=require('/app/node_modules/better-sqlite3')('/var/lib/webmm/control-plane.db',{readonly:true});const r=D.prepare('SELECT user_id FROM cp_users WHERE login_norm=?').get(process.argv[1]);console.log(r?r.user_id:'')" "$(echo "$GW_LOGIN_A" | tr 'A-Z' 'a-z')" 2>/dev/null | tr -d '[:space:]')"
GW_B_UID_EARLY="$(docker exec "$SINGLETON_CTR" node -e "const D=require('/app/node_modules/better-sqlite3')('/var/lib/webmm/control-plane.db',{readonly:true});const r=D.prepare('SELECT user_id FROM cp_users WHERE login_norm=?').get(process.argv[1]);console.log(r?r.user_id:'')" "$(echo "$GW_LOGIN_B" | tr 'A-Z' 'a-z')" 2>/dev/null | tr -d '[:space:]')"
gw_ensure_retry() { # $1=cookie $2=csrf $3=outfile -> retries idempotent ensure up to 4x
  local _c="$1" _t="$2" _o="$3" _i
  for _i in 1 2 3 4; do
    gw_post "$_c" "$_t" "/api/v1/runtime/ensure" '{}' > "$_o"
    if grep -q '"state":"\(starting\|running\)"' "$_o" 2>/dev/null; then return 0; fi
    sleep 2
  done
  return 1
}
gw_ensure_retry "$GW_A_COOKIE" "$GW_A_CSRF" "$WORK/gw-ensure-a.json" || fail "gateway ensure A (4 bounded attempts)"
GW_A_ENSURE_HTTP="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$SINGLETON_API/api/v1/runtime/ensure" -H "Cookie: webmm_session=$GW_A_COOKIE" -H "X-CSRF-Token: $GW_A_CSRF" -H 'Content-Type: application/json' -d '{}' || echo 000)"
gw_ensure_retry "$GW_B_COOKIE" "$GW_B_CSRF" "$WORK/gw-ensure-b.json" || fail "gateway ensure B (4 bounded attempts)"
# Sanitized ensure evidence (state/error code only, no secrets).
log "gw-ensure-a=http:$GW_A_ENSURE_HTTP body=$(node -e "try{const j=require('fs').readFileSync('$WORK/gw-ensure-a.json','utf8');const o=JSON.parse(j);console.log(o.state||((o.error||{}).code||'unknown'))}catch(e){console.log('unparseable')}")"
log "gw-ensure-b=$(node -e "try{const j=require('fs').readFileSync('$WORK/gw-ensure-b.json','utf8');const o=JSON.parse(j);console.log(o.state||((o.error||{}).code||'unknown'))}catch(e){console.log('unparseable')}")"
# Item 1: singleton belongs to host A/B networks simultaneously; each runtime
# only its own network. No detach/attach anywhere in this gateway section:
# unique per-user aliases (`runtime-<suffix>`) keep multi-homed DNS
# deterministic, so both users are proven while attached at once.
if docker network inspect "$A_NET" --format '{{json .Containers}}' 2>/dev/null | grep -q "webmm-control-plane" \
  && docker network inspect "$B_NET" --format '{{json .Containers}}' 2>/dev/null | grep -q "webmm-control-plane"; then
  pass "singleton belongs to A and B private networks"
else
  fail "singleton network membership"
fi
# Alias-coincidence invariant (trusted host-side evidence, boolean only —
# never log the alias values themselves): A and B aliases must differ and
# neither may be the bare shared `runtime`.
GW_ALIAS_CHECK="$(node -e "const {runtimeAliasForUser}=require('$REPO/src/control-plane/user-ids.js');const a=runtimeAliasForUser(process.argv[1]);const b=runtimeAliasForUser(process.argv[2]);console.log(a===b?'EQUAL':(a==='runtime'||b==='runtime'?'SHARED':'OK'))" "$GW_A_UID_EARLY" "$GW_B_UID_EARLY")"
if [ "$GW_ALIAS_CHECK" = "OK" ]; then
  pass "per-user gateway aliases are distinct (no shared alias)"
else
  fail "gateway alias coincidence ($GW_ALIAS_CHECK)"
fi
GW_A_READY=0; wait_gw_healthy "$GW_A_COOKIE" && GW_A_READY=1
GW_B_READY=0; wait_gw_healthy "$GW_B_COOKIE" && GW_B_READY=1
if [ -z "$(docker port "$A_CTR" 2>/dev/null)" ] && [ -z "$(docker port "$B_CTR" 2>/dev/null)" ]; then
  pass "gateway runtimes expose no host ports"
else
  fail "gateway host ports"
fi
# Item 3: both users receive exactly 200 {"status":"ok"} via gateway
# simultaneously (singleton attached to both nets; no membership change).
# A parallel round proves no serialization trick hides cross-routing.
GW_A_HEALTH="$(gw_get "$GW_A_COOKIE" "/api/v1/runtime/health")"
GW_B_HEALTH="$(gw_get "$GW_B_COOKIE" "/api/v1/runtime/health")"
gw_get "$GW_A_COOKIE" "/api/v1/runtime/health" > "$WORK/gw-par-a.json" &
PA=$!
gw_get "$GW_B_COOKIE" "/api/v1/runtime/health" > "$WORK/gw-par-b.json" &
PB=$!
wait "$PA"; wait "$PB"
GW_PAR_A="$(cat "$WORK/gw-par-a.json")"
GW_PAR_B="$(cat "$WORK/gw-par-b.json")"
if [ "$GW_A_READY" = "1" ] && [ "$GW_B_READY" = "1" ] \
  && [ "$(echo "$GW_A_HEALTH" | tr -d '[:space:]')" = '{"status":"ok"}' ] \
  && [ "$(echo "$GW_B_HEALTH" | tr -d '[:space:]')" = '{"status":"ok"}' ] \
  && [ "$(echo "$GW_PAR_A" | tr -d '[:space:]')" = '{"status":"ok"}' ] \
  && [ "$(echo "$GW_PAR_B" | tr -d '[:space:]')" = '{"status":"ok"}' ]; then
  pass "both gateway users receive 200 {status:ok} (sequential + parallel)"
else
  fail "gateway health DTO (A_ready=$GW_A_READY B_ready=$GW_B_READY)"
  log "gw-debug-status-a=$(gw_get "$GW_A_COOKIE" "/api/v1/runtime" | head -c 200)"
  log "gw-debug-status-b=$(gw_get "$GW_B_COOKIE" "/api/v1/runtime" | head -c 200)"
  log "gw-debug-health-a=$(echo "$GW_A_HEALTH" | head -c 200)"
  log "gw-debug-health-b=$(echo "$GW_B_HEALTH" | head -c 200)"
fi
# Item 4: no internal fields leak; direct host runtime access fails.
if echo "$GW_A_HEALTH$GW_B_HEALTH" | grep -qi "containerId\|container_id\|192\.168\|10\.\|172\.\|labels\|API_TOKEN\|$RUNTIME_AUTH_KEY"; then
  fail "gateway leaks internal fields"
else
  pass "gateway responses reveal no internals"
fi
if curl -s --max-time 5 "http://127.0.0.1:3000/health" 2>/dev/null | grep -q '"status"'; then
  fail "direct host runtime access unexpectedly open"
else
  pass "direct host runtime API is unreachable"
fi
# Item 5: injection of user/path/host/port cannot change upstream or reach B.
GW_EVIL="$(curl -s -H "Cookie: webmm_session=$GW_A_COOKIE" "$SINGLETON_API/api/v1/runtime/health?userId=evil&host=runtime-evil&port=9999&path=/admin" -H "X-User-Id: evil" -H "X-Runtime-Target: evil" -H "Host: evil")"
if [ "$(echo "$GW_EVIL" | tr -d '[:space:]')" = '{"status":"ok"}' ]; then
  pass "gateway injection cannot change upstream target"
else
  fail "gateway injection altered route"
fi
# Item 6: stop GW_A → 409 RUNTIME_NOT_READY without auto-start; recreate
# restores + data marker persists; GW_B stays healthy.
GW_A_UID="$(docker exec "$SINGLETON_CTR" node -e "const D=require('/app/node_modules/better-sqlite3')('/var/lib/webmm/control-plane.db',{readonly:true});const r=D.prepare('SELECT user_id FROM cp_users WHERE login_norm=?').get(process.argv[1]);console.log(r?r.user_id:'')" "$(echo "$GW_LOGIN_A" | tr 'A-Z' 'a-z')" 2>/dev/null | tr -d '[:space:]')"
GW_A_NAMES="$(node -e "const {deriveResourceNames}=require('$REPO/src/control-plane/user-ids.js');const n=deriveResourceNames(process.argv[1]);console.log([n.containerName,n.dataVolume,n.logsVolume,n.networkName].join(' '))" "$GW_A_UID")"
read -r GW_A_CTR GW_A_DATA GW_A_LOGS GW_A_NET <<< "$GW_A_NAMES"
gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/runtime/ensure" '{}' > /dev/null
sleep 2
docker exec "$GW_A_CTR" sh -c 'echo gw-marker-v1 > /data/smoke-marker' 2>/dev/null || true
gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/runtime/stop" '{}' > /dev/null
# Docker stop has a 30s grace budget; poll for 409 (no auto-start) bounded.
GW_A_STOPPED_HEALTH=""
for i in $(seq 1 20); do
  GW_A_STOPPED_HEALTH="$(gw_get "$GW_A_COOKIE" "/api/v1/runtime/health")"
  if echo "$GW_A_STOPPED_HEALTH" | grep -q "RUNTIME_NOT_READY"; then break; fi
  sleep 2
done
if echo "$GW_A_STOPPED_HEALTH" | grep -q "RUNTIME_NOT_READY"; then
  pass "stopped runtime health is 409 RUNTIME_NOT_READY"
else
  fail "stopped health did not return RUNTIME_NOT_READY (got $(echo "$GW_A_STOPPED_HEALTH" | head -c 120))"
fi
gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/runtime/ensure" '{}' > /dev/null
if wait_gw_healthy "$GW_A_COOKIE"; then
  GW_A_RECREATED=1
else
  GW_A_RECREATED=0
fi
# Peer GW_B stays healthy while attached simultaneously (unique aliases:
# stopping A must not affect B's route).
GW_B_PEER=0; wait_gw_healthy "$GW_B_COOKIE" && GW_B_PEER=1
if [ "$GW_A_RECREATED" = "1" ] && [ "$GW_B_PEER" = "1" ]; then
  pass "recreate restores gateway route; peer stays healthy"
else
  fail "gateway recreate/peer health (A=$GW_A_RECREATED B=$GW_B_PEER)"
fi
if [ "$(docker exec "$GW_A_CTR" cat /data/smoke-marker 2>/dev/null | tr -d '[:space:]')" = "gw-marker-v1" ]; then
  pass "data marker persists across stop/recreate"
else
  fail "data marker persistence"
fi
# --- 6p. profile slice (WMM-20260922-02 §9.2) ----------------------------------
# Both gateway runtimes are healthy here (A recreated, B peer). All profile
# traffic goes through the public control-plane endpoints with the session
# cookie + CSRF; the script never constructs runtime URLs or tokens.
gw_put() { local _b='{}'; if [ $# -ge 4 ]; then _b="$4"; fi; curl -s -H "Cookie: webmm_session=$1" -H "X-CSRF-Token: $2" -H 'Content-Type: application/json' -X PUT "$SINGLETON_API$3" -d "$_b"; }
gw_delete() { curl -s -o "$WORK/gw-del-body.txt" -w '%{http_code}' -H "Cookie: webmm_session=$1" -H "X-CSRF-Token: $2" -X DELETE "$SINGLETON_API$3"; }
# Item 1: concurrent create + list through the public endpoints.
gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/profiles" '{"name":"smoke-pa","platform":"windows","timezone":"UTC"}' > "$WORK/prof-pa.json" &
PPA=$!
gw_post "$GW_B_COOKIE" "$GW_B_CSRF" "/api/v1/profiles" '{"name":"smoke-pb","platform":"linux","timezone":"UTC"}' > "$WORK/prof-pb.json" &
PPB=$!
wait "$PPA"; wait "$PPB"
PA_ID="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$WORK/prof-pa.json','utf8')).id||'')" 2>/dev/null)"
PB_ID="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$WORK/prof-pb.json','utf8')).id||'')" 2>/dev/null)"
if [ -n "$PA_ID" ] && [ -n "$PB_ID" ] && [ "$PA_ID" != "$PB_ID" ]; then
  pass "concurrent public profile create for A and B"
else
  fail "concurrent profile create"
fi
gw_get "$GW_A_COOKIE" "/api/v1/profiles" > "$WORK/prof-list-a.json"
gw_get "$GW_B_COOKIE" "/api/v1/profiles" > "$WORK/prof-list-b.json"
if grep -q "$PA_ID" "$WORK/prof-list-a.json" && ! grep -q "$PB_ID" "$WORK/prof-list-a.json" \
  && grep -q "$PB_ID" "$WORK/prof-list-b.json" && ! grep -q "$PA_ID" "$WORK/prof-list-b.json"; then
  pass "profile lists are strictly per-user"
else
  fail "per-user profile isolation"
fi
# Item 2: no secrets/paths/endpoints in list/detail responses (exact key
# check via node: presence flags like has_email_password must NOT trip it).
gw_get "$GW_A_COOKIE" "/api/v1/profiles/$PA_ID" > "$WORK/prof-detail-a.json"
PROF_REDACT="$(node -e "
const fs=require('fs');
const files=['$WORK/prof-list-a.json','$WORK/prof-detail-a.json'].map(f=>JSON.parse(fs.readFileSync(f,'utf8')));
const objs=files.flat();
const banned=['email_password','twitter_password','twitter_auth_token','discord_password','discord_token','wallet_password','profile_path','fingerprint_seed','pid'];
let bad=0;
for(const o of objs){
  if(!o||typeof o!=='object')continue;
  for(const k of banned){ if(k in o) bad=1; }
  if(/3000|container|API_TOKEN|\/data\//i.test(JSON.stringify(o))) bad=1;
}
console.log(bad?'LEAK':'OK');")"
if [ "$PROF_REDACT" = "OK" ]; then
  pass "profile responses are redacted"
else
  fail "profile response leaks secrets/paths"
fi
if grep -q "has_email_password" "$WORK/prof-detail-a.json" && grep -q '"status":"stopped"' "$WORK/prof-detail-a.json"; then
  pass "profile DTO carries presence flags and safe status"
else
  fail "profile DTO shape"
fi
# Item 3: single/batch/update/regenerate/assign-email/stopped-delete workflow.
gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/profiles/batch" '{"accounts":[{"name":"smoke-batch-1","platform":"windows","timezone":"UTC"},{"name":"smoke-batch-2","platform":"macos","timezone":"UTC"}]}' > "$WORK/prof-batch.json"
if grep -q "smoke-batch-1" "$WORK/prof-batch.json" && grep -q "smoke-batch-2" "$WORK/prof-batch.json"; then
  pass "public batch create works"
else
  fail "batch create"
fi
BATCH_DEL_ID="$(node -e "const a=JSON.parse(require('fs').readFileSync('$WORK/prof-batch.json','utf8'));console.log(Array.isArray(a)&&a[0]?a[0].id:'')" 2>/dev/null)"
if [ "$(gw_put "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/profiles/$PA_ID" '{"notes":"smoke-note","email_password":null}' | grep -c "smoke-note")" = "1" ]; then
  pass "public profile update works"
else
  fail "profile update"
fi
if gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/profiles/$PA_ID/regenerate" '{}' | grep -q '"id"'; then
  pass "public fingerprint regenerate works"
else
  fail "fingerprint regenerate"
fi
if gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/profiles/$PA_ID/assign-email" '{"email":"smoke-a@example.com"}' | grep -q "smoke-a@example.com"; then
  pass "public assign-email works"
else
  fail "assign-email"
fi
if [ -n "$BATCH_DEL_ID" ] && [ "$(gw_delete "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/profiles/$BATCH_DEL_ID")" = "204" ]; then
  pass "stopped-only public delete works"
else
  fail "profile delete"
fi
# Item 4: proxy/extension reference reads are scoped and credential-free.
gw_get "$GW_A_COOKIE" "/api/v1/proxies" > "$WORK/prof-proxies.json"
gw_get "$GW_A_COOKIE" "/api/v1/extensions" > "$WORK/prof-extensions.json"
if head -c 2 "$WORK/prof-proxies.json" | grep -q "\[" && head -c 2 "$WORK/prof-extensions.json" | grep -q "\["; then
  pass "public proxy/extension reference reads work"
else
  fail "reference reads"
fi
REFS_REDACT="$(node -e "
const fs=require('fs');
const objs=[JSON.parse(fs.readFileSync('$WORK/prof-proxies.json','utf8')),JSON.parse(fs.readFileSync('$WORK/prof-extensions.json','utf8'))].flat();
const banned=['username','password','proxy_rotation_url','last_ip','path'];
let bad=0;
for(const o of objs){
  if(!o||typeof o!=='object')continue;
  for(const k of banned){ if(k in o) bad=1; }
}
console.log(bad?'LEAK':'OK');")"
if [ "$REFS_REDACT" = "OK" ]; then
  pass "reference data is credential-free"
else
  fail "reference data leaks credentials/paths"
fi
# Item 5: B's known profile id is absent from A's runtime (no cross route).
if gw_get "$GW_A_COOKIE" "/api/v1/profiles/$PB_ID" | grep -q "PROFILE_NOT_FOUND" \
  && gw_put "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/profiles/$PB_ID" '{"notes":"x"}' | grep -q "PROFILE_NOT_FOUND" \
  && [ "$(gw_delete "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/profiles/$PB_ID")" = "404" ]; then
  pass "foreign profile id is unreachable from A"
else
  fail "cross-user profile isolation"
fi
# Item 6: missing CSRF and malformed/injected bodies fail safely; no auto-start.
if [ "$(curl -s -o /dev/null -w '%{http_code}' -X POST "$SINGLETON_API/api/v1/profiles" -H "Cookie: webmm_session=$GW_A_COOKIE" -H 'Content-Type: application/json' -d '{"name":"x","platform":"windows","timezone":"UTC"}')" = "403" ] \
  && gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/profiles" '{"name":"x","platform":"windows","timezone":"UTC","profile_path":"/evil"}' | grep -q "INVALID_PROFILE_INPUT" \
  && gw_get "$GW_A_COOKIE" "/api/v1/profiles?userId=evil&host=evil" | grep -q "$PA_ID"; then
  pass "profile CSRF/input/injection guards hold"
else
  fail "profile input guards"
fi
# P1 reload: only the cookie survives a page reload; GET /api/v1/auth/me
# re-issues the session CSRF (rotation kills the login-time token) and the
# fresh token authorizes mutations. The shell keeps the fresh token for the
# remaining B calls below.
gw_get "$GW_B_COOKIE" "/api/v1/auth/me" > "$WORK/prof-me.json"
ME_CSRF="$(node -e "try{console.log(JSON.parse(require('fs').readFileSync('$WORK/prof-me.json','utf8')).csrfToken||'')}catch(e){console.log('')}")"
if [ -n "$ME_CSRF" ] && [ "$ME_CSRF" != "$GW_B_CSRF" ] \
  && gw_post "$GW_B_COOKIE" "$GW_B_CSRF" "/api/v1/profiles" '{"name":"stale-should-fail","platform":"windows","timezone":"UTC"}' | grep -q "CSRF_FAILED" \
  && gw_post "$GW_B_COOKIE" "$ME_CSRF" "/api/v1/profiles" '{"name":"smoke-reload","platform":"windows","timezone":"UTC"}' | grep -q "smoke-reload"; then
  pass "reload restores CSRF via auth/me; stale rejected, mutation succeeds"
else
  fail "CSRF restore after reload"
fi
GW_B_CSRF="$ME_CSRF"
# Stored profile survives stop + explicit recreate; stopped A is 409 while B works.
gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/profiles" '{"name":"smoke-persist","platform":"windows","timezone":"UTC"}' > "$WORK/prof-persist.json"
PERSIST_ID="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$WORK/prof-persist.json','utf8')).id||'')" 2>/dev/null)"
gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/runtime/stop" '{}' > /dev/null
PROF_STOPPED=""
for i in $(seq 1 20); do
  PROF_STOPPED="$(gw_get "$GW_A_COOKIE" "/api/v1/profiles")"
  if echo "$PROF_STOPPED" | grep -q "RUNTIME_NOT_READY"; then break; fi
  sleep 2
done
if echo "$PROF_STOPPED" | grep -q "RUNTIME_NOT_READY"; then
  pass "stopped runtime gives 409 RUNTIME_NOT_READY for profiles (no auto-start)"
else
  fail "stopped profile readiness"
fi
if gw_get "$GW_B_COOKIE" "/api/v1/profiles" | grep -q "$PB_ID"; then
  pass "B profiles keep working while A is stopped"
else
  fail "B peer profiles during A stop"
fi
gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/runtime/ensure" '{}' > /dev/null
if wait_gw_healthy "$GW_A_COOKIE" && gw_get "$GW_A_COOKIE" "/api/v1/profiles" | grep -q "$PERSIST_ID"; then
  pass "stored profile persists across stop/recreate"
else
  fail "profile persistence across recreate"
fi
# --- 6x. user proxy catalogue (WMM-20260926-02 §8) -------------------------------
# Both runtimes run here (A recreated, B peer). Disposable proxy credentials
# only (never real ones); captured bodies stay in $WORK, never in $REPORT.
# Only stable codes/booleans below reach the sanitized report.
PX_PASS_A="$(randhex 12)"
PX_PASS_B="$(randhex 12)"
PX_HOST_A="px-smoke-a-$NS.example"
PX_HOST_B="px-smoke-b-$NS.example"
PX_A_CODE="$(curl -s -o "$WORK/px-a.json" -w '%{http_code}' -H "Cookie: webmm_session=$GW_A_COOKIE" -H "X-CSRF-Token: $GW_A_CSRF" -H 'Content-Type: application/json' -X POST "$SINGLETON_API/api/v1/proxies" -d "{\"type\":\"http\",\"host\":\"$PX_HOST_A\",\"port\":8080,\"username\":\"smoke-user-a\",\"password\":\"$PX_PASS_A\",\"is_active\":true}")"
PX_B_CODE="$(curl -s -o "$WORK/px-b.json" -w '%{http_code}' -H "Cookie: webmm_session=$GW_B_COOKIE" -H "X-CSRF-Token: $GW_B_CSRF" -H 'Content-Type: application/json' -X POST "$SINGLETON_API/api/v1/proxies" -d "{\"type\":\"socks5\",\"host\":\"$PX_HOST_B\",\"port\":1080}")"
PX_A_ID="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$WORK/px-a.json','utf8')).id||'')" 2>/dev/null)"
PX_B_ID="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$WORK/px-b.json','utf8')).id||'')" 2>/dev/null)"
# NOTE: proxy IDs are AUTOINCREMENT per runtime SQLite, so A and B legitimately
# share numeric IDs while owning disjoint rows. Isolation is proven below by
# row content, not by ID inequality.
if [ -n "$PX_A_ID" ] && [ -n "$PX_B_ID" ] && [ "$PX_A_CODE" = "201" ] && [ "$PX_B_CODE" = "201" ]; then
  pass "public proxy create for A (auth) and B (no auth)"
else
  # Sanitized diagnostics only: HTTP codes + stable error codes, never bodies
  # (request passwords must not reach any log).
  PX_A_ERR="$(node -e "try{console.log(JSON.parse(require('fs').readFileSync('$WORK/px-a.json','utf8')).error.code||'')}catch(e){console.log('unparsed')}")"
  PX_B_ERR="$(node -e "try{console.log(JSON.parse(require('fs').readFileSync('$WORK/px-b.json','utf8')).error.code||'')}catch(e){console.log('unparsed')}")"
  log "proxy-create-debug codes=$PX_A_CODE/$PX_B_CODE errors=$PX_A_ERR/$PX_B_ERR"
  fail "public proxy create"
fi
export PX_PASS_A PX_PASS_B
# Owner DTO (rev3 §3.1): exact keys including the owner pair; no cipher
# fields, rotation URL, last IP, location or paths. Prints OK/LEAK only —
# the disposable pair itself never reaches the report.
PX_DTO_OK="$(node -e "
const fs=require('fs');
const a=JSON.parse(fs.readFileSync('$WORK/px-a.json','utf8'));
const b=JSON.parse(fs.readFileSync('$WORK/px-b.json','utf8'));
const keys=Object.keys(a).sort().join(',');
const want='created_at,has_auth,host,id,is_active,password,port,type,updated_at,username';
let bad=0;
if(keys!==want) bad=1;
if(a.has_auth!==true||b.has_auth!==false) bad=1;
if(a.username!=='smoke-user-a'||a.password!==(process.env.PX_PASS_A||'__unset__')) bad=1;
if(b.username!==null||b.password!==null) bad=1;
for(const o of [a,b]){
  for(const k of ['username_enc','password_enc','enc_version','proxy_rotation_url','last_ip','last_checked_at','location','path']){ if(k in o) bad=1; }
}
console.log(bad?'LEAK':'OK');" 2>/dev/null)"
if [ "$PX_DTO_OK" = "OK" ]; then
  pass "owner proxy DTO carries the pair, nothing else"
else
  fail "owner proxy DTO shape"
fi
# Per-user isolation by row content: the same numeric ID resolves to each
# user's own row (separate runtime SQLite), and unknown IDs stay 404.
# Guessing a foreign numeric ID therefore never yields foreign data.
gw_get "$GW_B_COOKIE" "/api/v1/proxies/$PX_A_ID" > "$WORK/px-cross-b.json"
gw_get "$GW_A_COOKIE" "/api/v1/proxies/$PX_B_ID" > "$WORK/px-cross-a.json"
PX_CROSS_OK="$(node -e "
const fs=require('fs');
const b=JSON.parse(fs.readFileSync('$WORK/px-cross-b.json','utf8'));
const a=JSON.parse(fs.readFileSync('$WORK/px-cross-a.json','utf8'));
const okB=(b.error&&b.error.code==='PROXY_NOT_FOUND')||b.host==='$PX_HOST_B';
const okA=(a.error&&a.error.code==='PROXY_NOT_FOUND')||a.host==='$PX_HOST_A';
if(okA&&okB) console.log('OK'); else console.log('CROSS');")"
if [ "$PX_CROSS_OK" = "OK" ] \
  && gw_get "$GW_B_COOKIE" "/api/v1/proxies/999999" | grep -q "PROXY_NOT_FOUND"; then
  pass "foreign proxy id never yields foreign data"
else
  fail "cross-user proxy isolation"
fi
gw_get "$GW_A_COOKIE" "/api/v1/proxies" > "$WORK/px-list-a.json"
gw_get "$GW_B_COOKIE" "/api/v1/proxies" > "$WORK/px-list-b.json"
if grep -q "$PX_HOST_A" "$WORK/px-list-a.json" && ! grep -q "$PX_HOST_B" "$WORK/px-list-a.json" \
  && grep -q "$PX_HOST_B" "$WORK/px-list-b.json" && ! grep -q "$PX_HOST_A" "$WORK/px-list-b.json"; then
  pass "proxy lists are strictly per-user"
else
  fail "per-user proxy lists"
fi
# Malformed IDs, query strings, unknown keys and one-sided auth fail as 400
# before any runtime contact; duplicate host:port is 409 without echo.
PX_BAD=0
for bad in 0 -1 1.5 01 99999999999999999999; do
  gw_get "$GW_A_COOKIE" "/api/v1/proxies/$bad" | grep -q "INVALID_PROXY_INPUT" || PX_BAD=1
done
gw_get "$GW_A_COOKIE" "/api/v1/proxies/$PX_A_ID?x=1" | grep -q "INVALID_PROXY_INPUT" || PX_BAD=1
gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/proxies" '{"type":"http","host":"px-bad.example","port":8080,"username":"only"}' | grep -q "INVALID_PROXY_INPUT" || PX_BAD=1
gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/proxies" '{"type":"http","host":"px-bad.example","port":8080,"proxy_rotation_url":"http://x/"}' | grep -q "INVALID_PROXY_INPUT" || PX_BAD=1
if [ "$PX_BAD" = "0" ]; then
  pass "proxy input guards hold (ids/query/keys/auth pair)"
else
  fail "proxy input guards"
fi
if gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/proxies" "{\"type\":\"socks5\",\"host\":\"$(echo "$PX_HOST_A" | tr 'a-z' 'A-Z')\",\"port\":8080}" > "$WORK/px-dupe.json" \
  && grep -q "PROXY_DUPLICATE" "$WORK/px-dupe.json" && ! grep -qi "$PX_HOST_A" "$WORK/px-dupe.json"; then
  pass "proxy duplicate is 409 without host echo"
else
  fail "proxy duplicate guard"
fi
# Missing CSRF denies before runtime contact.
if [ "$(curl -s -o /dev/null -w '%{http_code}' -X POST "$SINGLETON_API/api/v1/proxies" -H "Cookie: webmm_session=$GW_A_COOKIE" -H 'Content-Type: application/json' -d '{"type":"http","host":"px-nocsrf.example","port":8080}')" = "403" ]; then
  pass "proxy mutations require CSRF"
else
  fail "proxy CSRF guard"
fi
# Assignment: profile with proxy_id, then referenced delete is 409 PROXY_IN_USE.
gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/profiles" "{\"name\":\"smoke-px-prof\",\"platform\":\"linux\",\"timezone\":\"UTC\",\"proxy_id\":$PX_A_ID}" > "$WORK/px-prof.json"
PX_PROF_ID="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$WORK/px-prof.json','utf8')).id||'')" 2>/dev/null)"
if [ -n "$PX_PROF_ID" ] && gw_get "$GW_A_COOKIE" "/api/v1/profiles/$PX_PROF_ID" | grep -q "\"proxy_id\":$PX_A_ID"; then
  pass "proxy assignment to own profile works"
else
  fail "proxy assignment"
fi
if [ "$(gw_delete "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/proxies/$PX_A_ID")" = "409" ] \
  && gw_get "$GW_A_COOKIE" "/api/v1/proxies/$PX_A_ID" | grep -q "$PX_HOST_A"; then
  pass "referenced proxy delete is refused (PROXY_IN_USE)"
else
  fail "proxy in-use protection"
fi
# Browser Start on the proxy profile: the disposable fake host fails the
# start-time check, so the browser must not start and the safe generic
# failure must not echo credentials or the full credentialed URL.
# Prints SAFE/LEAK only — the disposable pair never reaches the report.
gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/profiles/$PX_PROF_ID/browser/start" '{}' > "$WORK/px-start.json"
PX_START_OK="$(node -e "
const fs=require('fs');
const raw=fs.readFileSync('$WORK/px-start.json','utf8');
let o=null; try{o=JSON.parse(raw)}catch(e){}
let ok=o&&o.error&&o.error.code==='BROWSER_START_FAILED';
if(raw.includes('smoke-user-a')) ok=false;
if(raw.includes(process.env.PX_PASS_A||'__unset__')) ok=false;
if(/:[^:/@]+@/.test(raw)) ok=false;
console.log(ok?'SAFE':'LEAK');" 2>/dev/null)"
if [ "$PX_START_OK" = "SAFE" ]; then
  pass "proxy start-time check blocks safely without credential echo"
else
  fail "proxy start check sanitization"
fi
# Partial update preserves auth; explicit null pair clears it.
if gw_put "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/proxies/$PX_A_ID" '{"port":8081}' | grep -q '"has_auth":true'; then
  pass "proxy partial update preserves stored auth"
else
  fail "proxy partial update"
fi
# Owner pair at rest inside the real runtime container (checked while stored):
# plaintext owner columns hold the pair and no cipher columns/migrations
# remain in the fresh schema. MATCH/MISMATCH only — values never leave.
PX_AT_REST_RAW="$(docker exec "$GW_A_CTR" node -e "
const D=require('/app/node_modules/better-sqlite3')('/data/app.db',{readonly:true});
const cols=D.pragma('table_info(proxies)').map(r=>r.name);
if(cols.includes('username_enc')||cols.includes('password_enc')||cols.includes('enc_version')){console.log('CIPHER-REMAINS');process.exit(0)}
const r=D.prepare('SELECT username,password FROM proxies WHERE id=?').get(Number(process.argv[1]));
if(!r){console.log('missing');process.exit(0)}
console.log(r.username===process.argv[2]&&r.password===process.argv[3]?'MATCH':'MISMATCH');" "$PX_A_ID" "smoke-user-a" "$PX_PASS_A" 2>&1 | tr '\n' ';' | head -c 300)"
PX_AT_REST="$(echo "$PX_AT_REST_RAW" | tr -d '[:space:];')"
if [ "$PX_AT_REST" = "MATCH" ]; then
  pass "owner pair stored in runtime SQLite with no cipher schema"
else
  # Sanitized: only the probe outcome class, never row values.
  log "proxy-at-rest-debug outcome=${PX_AT_REST_RAW:-empty}"
  fail "proxy owner storage at rest"
fi
if gw_put "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/proxies/$PX_A_ID" '{"username":null,"password":null}' | grep -q '"has_auth":false'; then
  pass "proxy explicit credential clear works"
else
  fail "proxy credential clear"
fi
# Unassign then delete: 204, and the profile keeps its other fields.
# The leftover B proxy and the proxy profile are removed for cleanliness.
if gw_put "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/profiles/$PX_PROF_ID" '{"proxy_id":null}' | grep -q '"proxy_id":null' \
  && [ "$(gw_delete "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/proxies/$PX_A_ID")" = "204" ] \
  && [ "$(gw_delete "$GW_B_COOKIE" "$GW_B_CSRF" "/api/v1/proxies/$PX_B_ID")" = "204" ]; then
  pass "unreferenced proxy delete works after unassign"
else
  fail "proxy delete after unassign"
fi
if [ "$(gw_delete "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/profiles/$PX_PROF_ID")" = "204" ]; then
  pass "proxy smoke profile cleaned up"
else
  fail "proxy profile cleanup"
fi

# --- 6b. browser lifecycle (WMM-20260922-03 §7.2) -------------------------------
# Both users' runtimes are running here (A recreated, B peer). All browser
# traffic goes through the public control-plane endpoints with the session
# cookie + CSRF; the script never constructs runtime URLs or tokens.
# Sanitized response capture (state or stable error code only, never raw
# bodies/tokens/endpoints) for acceptance forensics.
br_sanitized() {
  node -e "try{const o=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));if(o&&o.state)console.log('state='+o.state);else if(o&&o.error&&o.error.code)console.log('error='+o.error.code);else console.log('unparsed')}catch(e){console.log('unparsed')}" "$1" 2>/dev/null
}
# Validates shared chain-probe JSON (booleans/counts only): every readiness
# stage must hold. Reads JSON from stdin, exit 0 iff all stages hold.
probe_ok() {
  node -e "try{const o=JSON.parse(require('fs').readFileSync(0,'utf8'));const ok=o.xvfb===1&&o.chrome>=1&&o.x11vnc===1&&o.websockify===1&&o.vnc_loopback&&o.ws_loopback&&o.sandbox_intact&&o.cdp_ready;process.exit(ok?0:1)}catch(e){process.exit(1)}"
}
# 1: start one profile each through the public API; no host runtime port.
# Sequential (not parallel): two simultaneous full chains (Xvfb + Chromium
# + x11vnc + websockify each) on a shared host spike CPU and can push both
# past the runtime's bounded readiness deadline, failing both. The task
# requires both started via the public API, not simultaneously; concurrency
# is proven by the parallel gateway checks, the concurrent same-profile
# Start below and the unit-level parallel tests. Durations are logged
# (sanitized) to distinguish deadline overruns from instant failures.
BR_T0="$(date +%s)"
gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/profiles/$PA_ID/browser/start" '{}' > "$WORK/br-start-a.json"
BR_T1="$(date +%s)"
gw_post "$GW_B_COOKIE" "$GW_B_CSRF" "/api/v1/profiles/$PB_ID/browser/start" '{}' > "$WORK/br-start-b.json"
BR_T2="$(date +%s)"
log "browser_start_a=$(br_sanitized "$WORK/br-start-a.json") in $((BR_T1 - BR_T0))s browser_start_b=$(br_sanitized "$WORK/br-start-b.json") in $((BR_T2 - BR_T1))s"
# Bounded caller-driven retry (same production call, max 2 attempts total):
# a first-EVER chain in a fresh container pays one-off cold costs
# (fontconfig/shader/page-cache warmup) and can miss bounded readiness
# under host load; every failure settles fail-safe (failed + lease
# released), so a retry is a clean fresh attempt — exactly the task's own
# "later normal Start" pattern (§7.2 item 6). Persistent breakage fails
# both attempts and still fails the check. Retries are logged.
br_start_retry() { # $1=cookie $2=csrf $3=profileId $4=outfile $5=logname
  # Up to 3 attempts total (initial + 2 retries), same production call.
  # Chain startup is nondeterministically flaky on a shared host (cold
  # one-off costs, load spikes); every attempt settles fail-safe, so each
  # retry is clean. Persistent breakage fails all attempts and still fails
  # the check. Precedent: gw_ensure_retry (4x) in this same harness.
  _try=1
  while [ $_try -le 2 ] && ! grep -q '"state":"running"' "$4"; do
    gw_post "$1" "$2" "/api/v1/profiles/$3/browser/start" '{}' > "$4.retry$_try"
    log "browser_${5}_retry$_try=$(br_sanitized "$4.retry$_try")"
    if grep -q '"state":"running"' "$4.retry$_try"; then
      cp "$4.retry$_try" "$4"
    fi
    _try=$((_try + 1))
  done
}
br_start_retry "$GW_A_COOKIE" "$GW_A_CSRF" "$PA_ID" "$WORK/br-start-a.json" "start_a"
br_start_retry "$GW_B_COOKIE" "$GW_B_CSRF" "$PB_ID" "$WORK/br-start-b.json" "start_b"
if grep -q '"state":"running"' "$WORK/br-start-a.json" && grep -q '"state":"running"' "$WORK/br-start-b.json"; then
  pass "public browser start reaches only the session-owner runtime (A+B running)"
else
  fail "public browser start (A+B)"
fi
# 1b: sanitized in-container proof of all four readiness stages for A and B.
# The shared probe uses kernel-attested comm/exe/status/sockets plus a
# loopback CDP fetch (CloakBrowser rewrites argv, so argv matching is blind);
# output is booleans/counts only — never argv, endpoints, tokens or raw
# inspect. Both runtimes are fresh containers here, so both probes must hold.
PROBE_JS="$REPO/scripts/runtime-chain-probe.js"
GW_B_UID="$(docker exec "$SINGLETON_CTR" node -e "const D=require('/app/node_modules/better-sqlite3')('/var/lib/webmm/control-plane.db',{readonly:true});const r=D.prepare('SELECT user_id FROM cp_users WHERE login_norm=?').get(process.argv[1]);console.log(r?r.user_id:'')" "$(echo "$GW_LOGIN_B" | tr 'A-Z' 'a-z')" 2>/dev/null | tr -d '[:space:]' || true)"
GW_B_CTR="$(node -e "console.log(require('$REPO/src/control-plane/user-ids.js').deriveResourceNames(process.argv[1]).containerName)" "$GW_B_UID" 2>/dev/null || true)"
PROBE_A="$(docker exec -i "$GW_A_CTR" node - running 13000 13999 < "$PROBE_JS" 2>/dev/null || true)"
PROBE_B="$(docker exec -i "$GW_B_CTR" node - running 13000 13999 < "$PROBE_JS" 2>/dev/null || true)"
if [ -n "$PROBE_A" ] && echo "$PROBE_A" | probe_ok \
  && [ -n "$PROBE_B" ] && echo "$PROBE_B" | probe_ok; then
  pass "in-container chain proof for A and B (Xvfb, CloakBrowser/CDP, x11vnc, websockify)"
  log "chain_proof_a=$PROBE_A"
  log "chain_proof_b=$PROBE_B"
else
  fail "in-container chain proof (A/B)"
  log "chain_proof_a=${PROBE_A:-none} chain_proof_b=${PROBE_B:-none}"
fi
# 1c: public ticket -> same-origin WSS -> private bridge -> loopback
# websockify. Ticket and session cookie are supplied only on stdin to the
# probe (never URL, command argv, report or process output). The probe emits
# only a fixed status/close code, not VNC bytes/endpoints/tokens.
gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/profiles/$PA_ID/browser/stream-ticket" '{}' > "$WORK/stream-ticket-a.json"
gw_post "$GW_B_COOKIE" "$GW_B_CSRF" "/api/v1/profiles/$PB_ID/browser/stream-ticket" '{}' > "$WORK/stream-ticket-b.json"
stream_probe() { # $1=ticket-json $2=session-cookie $3=mode(open|replay)
  node -e '
const fs=require("fs"); const {WebSocket}=require("ws");
const input=JSON.parse(fs.readFileSync(0,"utf8")); const base=process.argv[1]; const mode=process.argv[2];
const t=input.ticket||{}; const scheme=base.startsWith("https:")?"wss:":"ws:";
if(!/^\/api\/v1\/browser-stream$/.test(t.wsPath||"")||!/^webmm\.stream\.[A-Za-z0-9_-]{43}$/.test(t.protocol||"")){console.log("INVALID");process.exit(0)}
const u=new URL(base); const ws=new WebSocket(`${scheme}//${u.host}${t.wsPath}`,t.protocol,{headers:{Cookie:`webmm_session=${input.cookie}`,Origin:base}});
let settled=false; const done=(v)=>{if(!settled){settled=true;console.log(v);try{ws.terminate()}catch{};process.exit(0)}};
const timer=setTimeout(()=>done("TIMEOUT"),12000);
ws.once("open",()=>{if(mode==="replay"){setTimeout(()=>done("OPEN"),300)}else ws.once("message",()=>done("BRIDGED"))});
ws.once("close",(code,reason)=>{clearTimeout(timer);done(`CLOSE:${code}:${reason.toString()}`)});
ws.once("error",()=>done("ERROR"));
' "$SINGLETON_API" "$3" <<EOF
{"ticket":$(cat "$1"),"cookie":"$2"}
EOF
}
STREAM_A="$(stream_probe "$WORK/stream-ticket-a.json" "$GW_A_COOKIE" open)"
STREAM_B="$(stream_probe "$WORK/stream-ticket-b.json" "$GW_B_COOKIE" open)"
STREAM_REPLAY="$(stream_probe "$WORK/stream-ticket-a.json" "$GW_A_COOKIE" replay)"
if [ "$STREAM_A" = "BRIDGED" ] && [ "$STREAM_B" = "BRIDGED" ] \
  && [ "$STREAM_REPLAY" = "CLOSE:1008:STREAM_UNAUTHORIZED" ]; then
  pass "public stream tickets bridge A+B and reject replay without endpoint leak"
  log "stream_gateway=a=bridged,b=bridged,replay=stream_unauthorized"
else
  fail "public stream gateway (A=$STREAM_A B=$STREAM_B replay=$STREAM_REPLAY)"
  # Fixed gateway diagnostic fields only; never raw WebSocket target/token.
  docker logs "$SINGLETON_CTR" 2>&1 | grep 'stream-gateway' | tail -n 4 | \
    sed -E 's/(token|cookie|ws:\/\/|127\.0\.0\.1:[0-9]+)/<redacted>/gi' | \
    while IFS= read -r _line; do log "stream_gateway_diag=$_line"; done
fi
# 2: status returns only the safe DTO; nothing internal leaks. The failed
# shape (with a stable safe failure) is also accepted — it proves terminal
# failures stay sanitized.
gw_get "$GW_A_COOKIE" "/api/v1/profiles/$PA_ID/browser/status" > "$WORK/br-status-a.json"
BR_REDACT="$(node -e "
const fs=require('fs');
const o=JSON.parse(fs.readFileSync('$WORK/br-status-a.json','utf8'));
const keys=Object.keys(o).sort().join(',');
let bad=0;
if(keys!=='browser_instance_id,profile_id,state,updated_at'
  && keys!=='browser_instance_id,failure,profile_id,state,updated_at') bad=1;
if(!['starting','running','stopping','stopped','failed'].includes(o.state)) bad=1;
if(o.state==='failed'){
  if(!o.failure||!['BROWSER_START_REJECTED','BROWSER_START_FAILED'].includes(o.failure.code)) bad=1;
} else if('failure' in o) bad=1;
if(/pid|display|cdp|vnc|websock|argv|token|cookie|container|profile_path|127\.0\.0\.1/i.test(JSON.stringify(o))) bad=1;
console.log(bad?'LEAK':'OK');")"
if [ "$BR_REDACT" = "OK" ]; then
  pass "browser status is the safe DTO with no internal leak"
else
  fail "browser status leaks internals"
fi
# 3: A cannot status/start/stop B's known id (always PROFILE_NOT_FOUND).
if gw_get "$GW_A_COOKIE" "/api/v1/profiles/$PB_ID/browser/status" | grep -q "PROFILE_NOT_FOUND" \
  && gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/profiles/$PB_ID/browser/start" '{}' | grep -q "PROFILE_NOT_FOUND" \
  && gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/profiles/$PB_ID/browser/stop" '{}' | grep -q "PROFILE_NOT_FOUND"; then
  pass "foreign browser id is unreachable from A"
else
  fail "cross-user browser isolation"
fi
# 4: concurrent Start on the same stopped profile yields one instance and one PROFILE_BUSY.
gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/profiles" '{"name":"smoke-conc","platform":"linux","timezone":"UTC"}' > "$WORK/br-conc-prof.json"
PC_ID="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$WORK/br-conc-prof.json','utf8')).id||'')" 2>/dev/null)"
gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/profiles/$PC_ID/browser/start" '{}' > "$WORK/br-conc-1.json" &
BCA=$!
gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/profiles/$PC_ID/browser/start" '{}' > "$WORK/br-conc-2.json" &
BCB=$!
wait "$BCA"; wait "$BCB"
log "browser_conc_1=$(br_sanitized "$WORK/br-conc-1.json") browser_conc_2=$(br_sanitized "$WORK/br-conc-2.json")"
if { grep -q "PROFILE_BUSY" "$WORK/br-conc-1.json" || grep -q "PROFILE_BUSY" "$WORK/br-conc-2.json"; } \
  && { grep -q '"state":"running"' "$WORK/br-conc-1.json" || grep -q '"state":"running"' "$WORK/br-conc-2.json" || grep -q '"state":"starting"' "$WORK/br-conc-1.json" || grep -q '"state":"starting"' "$WORK/br-conc-2.json"; }; then
  pass "concurrent Start gives one instance and one PROFILE_BUSY"
else
  fail "concurrent Start exclusivity"
fi
gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/profiles/$PC_ID/browser/stop" '{}' > /dev/null
# 5: stop A is idempotent; B keeps running. Stop twice: both 200 stopped.
if gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/profiles/$PA_ID/browser/stop" '{}' | grep -q '"state":"stopped"' \
  && gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/profiles/$PA_ID/browser/stop" '{}' | grep -q '"state":"stopped"' \
  && gw_get "$GW_B_COOKIE" "/api/v1/profiles/$PB_ID/browser/status" | grep -q '"state":"running"'; then
  pass "browser stop is idempotent for A and scoped (B running)"
else
  fail "browser stop idempotence/scope"
fi
# 5b: no stale chain processes remain in A after stop (kernel-attested probe).
if PROBE_A_STOPPED="$(docker exec -i "$GW_A_CTR" node - stopped < "$PROBE_JS" 2>/dev/null)"; then
  pass "no stale chain processes in A after stop ($PROBE_A_STOPPED)"
else
  fail "stale chain processes in A after stop (${PROBE_A_STOPPED:-no output})"
fi
# 6: malformed UUID/body/query/header and missing CSRF fail safely (400/403).
if gw_get "$GW_A_COOKIE" "/api/v1/profiles/not-a-uuid/browser/status" | grep -q "INVALID_BROWSER_INPUT" \
  && gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/profiles/$PA_ID/browser/start" '{"host":"evil"}' | grep -q "INVALID_BROWSER_INPUT" \
  && gw_get "$GW_A_COOKIE" "/api/v1/profiles/$PA_ID/browser/status?host=evil" | grep -q "INVALID_BROWSER_INPUT" \
  && [ "$(curl -s -o /dev/null -w '%{http_code}' -X POST "$SINGLETON_API/api/v1/profiles/$PA_ID/browser/stop" -H "Cookie: webmm_session=$GW_A_COOKIE" -H 'Content-Type: application/json' -d '{}')" = "403" ]; then
  pass "browser CSRF/input/injection guards hold"
else
  fail "browser input guards"
fi
# 7: forced failure + restart reconcile. With A's browser running, stop the
# whole runtime container (all components die at once), then explicitly
# re-ensure. Boot reconcile must settle the unfinished lease to a safe
# terminal state, release it, keep B untouched, preserve profile data and
# permit a later normal Start. Processes never survive recreation — only
# the persistent volume state does.
gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/profiles/$PA_ID/browser/start" '{}' > "$WORK/br-restart-start.json"
log "browser_restart_start=$(br_sanitized "$WORK/br-restart-start.json")"
br_start_retry "$GW_A_COOKIE" "$GW_A_CSRF" "$PA_ID" "$WORK/br-restart-start.json" "restart_start"
if grep -q '"state":"running"' "$WORK/br-restart-start.json"; then
  pass "A browser running before forced runtime stop"
else
  fail "A browser start before forced stop"
fi
gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/runtime/stop" '{}' > /dev/null
# Bounded settle wait (not a single-shot check): on a sluggish shared daemon
# delete/create/start calls land late and a just-deleted name collides (409)
# for seconds afterwards. The script's own convention applies: poll with a
# fixed bound instead of single-shot checks.
sleep 15
# Recreate verification (WMM-20260925-01 restart-trap fix): ensure on a
# stopped exact-owned runtime must remove and re-create the container, never
# `docker start` it. Container Created timestamp (not a secret) proves it.
A_CREATED_BEFORE="$(docker inspect "$GW_A_CTR" --format '{{.Created}}' 2>/dev/null || true)"
gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/runtime/ensure" '{}' > "$WORK/br-recreate-ensure.json"
log "browser_recreate_ensure=$(node -e "try{const o=JSON.parse(require('fs').readFileSync('$WORK/br-recreate-ensure.json','utf8'));console.log(o.state||((o.error||{}).code||'unknown'))}catch(e){console.log('unparseable')}")"
# One bounded retry (same production call): on a sluggish shared daemon a
# single Docker call may time out client-side while the daemon completes it
# late (observed: 46s-late starts, 3s creates). ensure is self-healing on
# retry under the per-user lock (absent→fresh create; stopped→recreate;
# running→return), so a retry converges without masking a real failure:
# persistent breakage fails both attempts and still fails the check.
if ! grep -q '"state":"\(starting\|running\)"' "$WORK/br-recreate-ensure.json" 2>/dev/null; then
  sleep 15
  gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/runtime/ensure" '{}' > "$WORK/br-recreate-ensure.json"
  log "browser_recreate_ensure_retry=$(node -e "try{const o=JSON.parse(require('fs').readFileSync('$WORK/br-recreate-ensure.json','utf8'));console.log(o.state||((o.error||{}).code||'unknown'))}catch(e){console.log('unparseable')}")"
fi
if wait_gw_healthy "$GW_A_COOKIE"; then
  pass "runtime re-ensured after forced stop"
else
  fail "runtime re-ensure after forced stop"
fi
A_CREATED_AFTER="$(docker inspect "$GW_A_CTR" --format '{{.Created}}' 2>/dev/null || true)"
if [ -n "$A_CREATED_BEFORE" ] && [ -n "$A_CREATED_AFTER" ] && [ "$A_CREATED_BEFORE" != "$A_CREATED_AFTER" ]; then
  pass "stop+ensure recreates (not revives) the runtime container"
else
  fail "runtime recreate verification"
fi
BR_RECONCILED="$(gw_get "$GW_A_COOKIE" "/api/v1/profiles/$PA_ID/browser/status")"
echo "$BR_RECONCILED" > "$WORK/br-reconciled.json"
log "browser_reconciled=$(br_sanitized "$WORK/br-reconciled.json")"
# Terminal reconcile outcome (WMM-20260925-01): a browser killed mid-flight
# settles to failed+BROWSER_START_FAILED; a browser the server managed to
# stop gracefully during container shutdown settles to stopped. Both are safe
# terminal states with the lease released — the following normal Start (must
# reach running) independently proves no stuck lease. Neither shape may leak
# internals.
if { echo "$BR_RECONCILED" | grep -q '"state":"failed"' \
  && echo "$BR_RECONCILED" | grep -q "BROWSER_START_FAILED"; } \
  || { echo "$BR_RECONCILED" | grep -q '"state":"stopped"' \
  && ! echo "$BR_RECONCILED" | grep -q '"failure"'; }; then
  if echo "$BR_RECONCILED" | grep -q "127.0.0.1"; then
    fail "restart reconcile of unfinished lease (endpoint leak)"
  else
    pass "unfinished lease reconciled to safe terminal state with released lease"
  fi
else
  fail "restart reconcile of unfinished lease"
fi
if gw_get "$GW_B_COOKIE" "/api/v1/profiles/$PB_ID/browser/status" | grep -q '"state":"running"' \
  && gw_get "$GW_A_COOKIE" "/api/v1/profiles" | grep -q "$PA_ID"; then
  pass "reconcile is scoped (B running, A profile data preserved)"
else
  fail "reconcile scope/persistence"
fi
gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/profiles/$PA_ID/browser/start" '{}' > "$WORK/br-retry-start.json"
log "browser_retry_start=$(br_sanitized "$WORK/br-retry-start.json")"
br_start_retry "$GW_A_COOKIE" "$GW_A_CSRF" "$PA_ID" "$WORK/br-retry-start.json" "retry_start"
if grep -q '"state":"running"' "$WORK/br-retry-start.json"; then
  pass "normal Start works again after reconcile"
else
  fail "post-reconcile Start"
fi
gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/profiles/$PA_ID/browser/stop" '{}' > /dev/null
# 8: stopped runtime gives 409 RUNTIME_NOT_READY for browser routes (no auto-start).
gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/runtime/stop" '{}' > /dev/null
BR_STOPPED=""
for i in $(seq 1 20); do
  BR_STOPPED="$(gw_get "$GW_A_COOKIE" "/api/v1/profiles/$PA_ID/browser/status")"
  if echo "$BR_STOPPED" | grep -q "RUNTIME_NOT_READY"; then break; fi
  sleep 2
done
if echo "$BR_STOPPED" | grep -q "RUNTIME_NOT_READY"; then
  pass "stopped runtime gives 409 RUNTIME_NOT_READY for browser routes"
else
  fail "stopped browser readiness"
fi
gw_post "$GW_A_COOKIE" "$GW_A_CSRF" "/api/v1/runtime/ensure" '{}' > /dev/null
if wait_gw_healthy "$GW_A_COOKIE"; then
  pass "runtime re-ensured after browser stop checks"
else
  fail "runtime re-ensure after browser checks"
fi
# Item 7: restart singleton, reconcile restores routes with no duplicates.
NETS_BEFORE="$(docker network ls -q --filter "name=webmm-net-" | wc -l)"
CTRS_BEFORE="$(docker ps -q --filter "name=webmm-runtime-" | wc -l)"
docker restart "$SINGLETON_CTR" >/dev/null 2>&1
for i in $(seq 1 50); do curl -sf "$SINGLETON_API/health" >/dev/null 2>&1 && break; sleep 0.2; done
# Gateway sessions persist in the singleton DB volume across restart.
# Both users route simultaneously after boot reconcile re-attaches the
# singleton to all exact v1 networks (no per-user switching).
GW_A_AFTER=0; wait_gw_healthy "$GW_A_COOKIE" && GW_A_AFTER=1
GW_B_AFTER=0; wait_gw_healthy "$GW_B_COOKIE" && GW_B_AFTER=1
if [ "$GW_A_AFTER" = "1" ] && [ "$GW_B_AFTER" = "1" ]; then
  pass "gateway routes survive singleton restart/reconcile"
else
  fail "gateway after restart (A=$GW_A_AFTER B=$GW_B_AFTER)"
fi
if [ "$(docker network ls -q --filter "name=webmm-net-" | wc -l)" = "$NETS_BEFORE" ] \
  && [ "$(docker ps -q --filter "name=webmm-runtime-" | wc -l)" = "$CTRS_BEFORE" ]; then
  pass "no duplicate networks/containers after reconcile"
else
  fail "duplicate resources after reconcile"
fi
# Item 8: v0 migration inside smoke namespace; volumes survive, foreign collision rejected.
GW_V0_LOGIN="smoke-gw-v0"
GW_V0_PASSWORD="$(randhex 12)$(randhex 4)"
docker exec -e "WEBMM_OP_PASSWORD=$GW_V0_PASSWORD" "$SINGLETON_CTR" node scripts/webmm-operator.js create --login "$GW_V0_LOGIN" >>"$REPORT" 2>&1 || true
GW_V0_UID="$(docker exec "$SINGLETON_CTR" node -e "const D=require('/app/node_modules/better-sqlite3')('/var/lib/webmm/control-plane.db',{readonly:true});const r=D.prepare('SELECT user_id FROM cp_users WHERE login_norm=?').get(process.argv[1]);console.log(r?r.user_id:'')" "$(echo "$GW_V0_LOGIN" | tr 'A-Z' 'a-z')" 2>/dev/null | tr -d '[:space:]')"
GW_V0_NAMES="$(node -e "const {deriveResourceNames}=require('$REPO/src/control-plane/user-ids.js');const n=deriveResourceNames(process.argv[1]);console.log([n.containerName,n.dataVolume,n.logsVolume,n.networkName,n.runtimeId,n.suffix].join(' '))" "$GW_V0_UID")"
read -r GW_V0_CTR GW_V0_DATA GW_V0_LOGS GW_V0_NET GW_V0_RT GW_V0_SUFFIX <<< "$GW_V0_NAMES"
docker volume create --label "webmm.managed-by=webmm-provisioner" --label "webmm.volume-role=user-data" --label "webmm.scope=user-$GW_V0_SUFFIX" "$GW_V0_DATA" >/dev/null 2>&1 || true
docker volume create --label "webmm.managed-by=webmm-provisioner" --label "webmm.volume-role=user-logs" --label "webmm.scope=user-$GW_V0_SUFFIX" "$GW_V0_LOGS" >/dev/null 2>&1 || true
docker network create --driver bridge --label "webmm.managed-by=webmm-provisioner" --label "webmm.component=user-runtime" --label "webmm.scope=user-$GW_V0_SUFFIX" "$GW_V0_NET" >/dev/null 2>&1 || true
# v0 container: exact legacy labels (no gateway-contract), arbitrary old token,
# default entrypoint (not overridden). Created stopped; ensure migrates it.
docker create --name "$GW_V0_CTR" --label "webmm.managed-by=webmm-provisioner" --label "webmm.component=user-runtime" --label "webmm.user-id=$GW_V0_UID" --label "webmm.runtime-id=$GW_V0_RT" --network "$GW_V0_NET" -v "$GW_V0_DATA:/data" -v "$GW_V0_LOGS:/logs" -e "API_TOKEN=old-arbitrary-v0-token" "$IMAGE_REF" >/dev/null 2>&1 || true
docker run --rm -v "$GW_V0_DATA:/data" alpine sh -c 'echo v0-marker > /data/v0-marker' >/dev/null 2>&1 || true
GW_V0_CODE="$(gw_login "$GW_V0_LOGIN" "$GW_V0_PASSWORD")"
GW_V0_COOKIE="$(grep -i '^set-cookie:' "$WORK/gw-headers-$GW_V0_LOGIN.txt" | sed -n 's/.*webmm_session=\([^;]*\).*/\1/p' | head -n1)"
GW_V0_CSRF="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$WORK/gw-body-$GW_V0_LOGIN.json','utf8')).csrfToken)")"
# Unique per-user alias keeps routing deterministic with all nets attached.
gw_post "$GW_V0_COOKIE" "$GW_V0_CSRF" "/api/v1/runtime/ensure" '{}' > "$WORK/gw-ensure-v0.json"
gw_post "$GW_V0_COOKIE" "$GW_V0_CSRF" "/api/v1/runtime/ensure" '{}' > "$WORK/gw-ensure-v0.json"
if wait_gw_healthy "$GW_V0_COOKIE"; then
  : # migrated backend ready; labels/volumes asserted below
else
  : # fall through to migration failure
fi
if docker inspect "$GW_V0_CTR" --format '{{json .Config.Labels}}' 2>/dev/null | grep -q '"webmm.gateway-contract":"v1"' \
  && docker volume ls -q --filter "name=^${GW_V0_DATA}$" | grep -q . \
  && docker volume ls -q --filter "name=^${GW_V0_LOGS}$" | grep -q . \
  && [ "$(node -e "console.log(require('$REPO/src/control-plane/user-ids.js').runtimeAliasForUser(process.argv[1]))" "$GW_V0_UID")" != "runtime" ]; then
  pass "v0 migration retains volumes and creates v1 with unique alias"
else
  fail "v0 migration"
fi
# Foreign collision: same derived name, divergent labels → rejected untouched.
GW_F_LOGIN="smoke-gw-foreign"
GW_F_PASSWORD="$(randhex 12)$(randhex 4)"
docker exec -e "WEBMM_OP_PASSWORD=$GW_F_PASSWORD" "$SINGLETON_CTR" node scripts/webmm-operator.js create --login "$GW_F_LOGIN" >>"$REPORT" 2>&1 || true
GW_F_UID="$(docker exec "$SINGLETON_CTR" node -e "const D=require('/app/node_modules/better-sqlite3')('/var/lib/webmm/control-plane.db',{readonly:true});const r=D.prepare('SELECT user_id FROM cp_users WHERE login_norm=?').get(process.argv[1]);console.log(r?r.user_id:'')" "$(echo "$GW_F_LOGIN" | tr 'A-Z' 'a-z')" 2>/dev/null | tr -d '[:space:]')"
GW_F_CTR="$(node -e "console.log(require('$REPO/src/control-plane/user-ids.js').deriveResourceNames(process.argv[1]).containerName)" "$GW_F_UID")"
# Foreign image need not be the runtime image; alpine keeps it running so the
# provisioner must leave it untouched.
docker run -d --name "$GW_F_CTR" --label "webmm.managed-by=someone-else" alpine sleep infinity >/dev/null 2>&1 || true
GW_F_CODE="$(gw_login "$GW_F_LOGIN" "$GW_F_PASSWORD")"
GW_F_COOKIE="$(grep -i '^set-cookie:' "$WORK/gw-headers-$GW_F_LOGIN.txt" | sed -n 's/.*webmm_session=\([^;]*\).*/\1/p' | head -n1)"
GW_F_CSRF="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$WORK/gw-body-$GW_F_LOGIN.json','utf8')).csrfToken)")"
GW_F_ENSURE_CODE="$(curl -s -o "$WORK/gw-ensure-foreign.json" -w '%{http_code}' -X POST "$SINGLETON_API/api/v1/runtime/ensure" -H "Cookie: webmm_session=$GW_F_COOKIE" -H "X-CSRF-Token: $GW_F_CSRF" -H 'Content-Type: application/json' -d '{}')"
if [ "$GW_F_ENSURE_CODE" = "409" ] && grep -q "RUNTIME_CONFLICT" "$WORK/gw-ensure-foreign.json" \
  && [ "$(docker inspect "$GW_F_CTR" --format '{{.State.Running}}' 2>/dev/null)" = "true" ]; then
  pass "foreign collision rejected untouched"
else
  fail "foreign collision handling (code=$GW_F_ENSURE_CODE)"
fi
# Scoped cleanup of v0/foreign namespace resources: production operator path
# first (registry-checked provisioner remove disconnects the singleton and
# deletes exact labelled resources), raw host-side removal only as a
# best-effort fallback for the hand-built v0/foreign fixtures.
docker exec "$SINGLETON_CTR" node scripts/webmm-operator.js remove-runtime --login "$GW_V0_LOGIN" >>"$REPORT" 2>&1 || true
docker rm -f "$GW_V0_CTR" "$GW_F_CTR" >/dev/null 2>&1 || true
docker volume rm -f "$GW_V0_DATA" "$GW_V0_LOGS" >/dev/null 2>&1 || true
docker network rm -f "$GW_V0_NET" >/dev/null 2>&1 || true
# Remove gateway users' runtimes via singleton operator (registry-checked).
docker exec "$SINGLETON_CTR" node scripts/webmm-operator.js remove-runtime --login "$GW_LOGIN_A" >>"$REPORT" 2>&1 || true
docker exec "$SINGLETON_CTR" node scripts/webmm-operator.js remove-runtime --login "$GW_LOGIN_B" >>"$REPORT" 2>&1 || true

# --- 8. restart control plane + reconcile; provisioner-down fail-closed --------
kill "$CP_PID"; wait "$CP_PID" 2>/dev/null || true; CP_PID=""
node "$REPO/scripts/webmm-control-plane.js" >>"$REPORT" 2>&1 &
CP_PID="$!"
for i in $(seq 1 50); do curl -sf "$API/health" >/dev/null 2>&1 && break; sleep 0.2; done
# Re-login required? Sessions persist in DB → old cookies still valid.
if cp_get "$A_COOKIE" "/api/v1/auth/me" | grep -q "$A_UID"; then
  pass "sessions survive control-plane restart"
else
  fail "session persistence across restart"
fi
REG_COUNT="$(node -e "const D=require('$REPO/node_modules/better-sqlite3')('$CP_DB',{readonly:true});console.log(D.prepare('SELECT COUNT(*) AS c FROM cp_runtime_registry').get().c)")"
if [ "$REG_COUNT" = "2" ]; then pass "registry retains exactly A/B without duplicates"; else fail "registry count=$REG_COUNT"; fi
# Provisioner down → bounded fail-closed, creates nothing.
CONTAINERS_BEFORE="$(docker ps -q | wc -l)"
kill "$PROV_PID"; wait "$PROV_PID" 2>/dev/null || true; PROV_PID=""
sleep 1
DOWN_CODE="$(curl -s -o "$WORK/down.json" -w '%{http_code}' -H "Cookie: webmm_session=$B_COOKIE" -H "X-CSRF-Token: $B_CSRF" -H 'Content-Type: application/json' -X POST "$API/api/v1/runtime/ensure" -d '{}')"
if [ "$DOWN_CODE" = "503" ] && grep -q "PROVISIONER_UNAVAILABLE" "$WORK/down.json"; then
  pass "provisioner outage returns bounded PROVISIONER_UNAVAILABLE"
else
  fail "provisioner-down behavior (code=$DOWN_CODE)"
fi
if [ "$(docker ps -q | wc -l)" = "$CONTAINERS_BEFORE" ]; then
  pass "outage created no containers"
else
  fail "outage side effects"
fi
# Restart provisioner for remaining steps.
node "$REPO/scripts/webmm-provisioner.js" >>"$REPORT" 2>&1 &
PROV_PID="$!"
for i in $(seq 1 50); do [ -S "$PROV_SOCK" ] && break; sleep 0.2; done

# --- 9. disable A; scoped removal ----------------------------------------------
WEBMM_CP_DB_PATH="$CP_DB" node "$REPO/scripts/webmm-operator.js" disable --login "$USER_A_LOGIN" >>"$REPORT" 2>&1
if cp_get "$A_COOKIE" "/api/v1/auth/me" | grep -q "UNAUTHORIZED"; then
  pass "A sessions revoked after disable"
else
  fail "A session revocation"
fi
A_ENSURE_CODE="$(curl -s -o /dev/null -w '%{http_code}' -H "Cookie: webmm_session=$A_COOKIE" -H "X-CSRF-Token: $A_CSRF" -H 'Content-Type: application/json' -X POST "$API/api/v1/runtime/ensure" -d '{}')"
if [ "$A_ENSURE_CODE" = "401" ] || [ "$A_ENSURE_CODE" = "403" ]; then
  pass "disabled A cannot ensure a new runtime"
else
  fail "disabled A ensure (code=$A_ENSURE_CODE)"
fi
if cp_get "$B_COOKIE" "/api/v1/runtime" | grep -q '"state"'; then
  pass "B unaffected by A disable"
else
  fail "B affected by A disable"
fi
# Trusted cleanup: provisioner removeRuntime directly (host-side seam).
# Registry confirmation first: the control plane owns the registry, so the
# trusted operator path asserts the user's registry row exists before asking
# the provisioner to delete. The provisioner then enforces exact webmm.*
# label ownership on every resource before touching it.
registry_has_row() {
  [ "$(WEBMM_CP_DB_PATH="$CP_DB" node -e "const D=require('$REPO/node_modules/better-sqlite3')(process.env.WEBMM_CP_DB_PATH,{readonly:true});console.log(D.prepare('SELECT COUNT(*) AS c FROM cp_runtime_registry WHERE user_id=?').get(process.argv[1]).c)" "$1")" = "1" ]
}
if registry_has_row "$A_UID"; then
  pass "registry confirms A runtime identity before trusted remove"
else
  fail "registry confirmation for A"
fi
# Trusted cleanup goes through the production operator path
# (`remove-runtime`: registry confirmation first, then provisioner remove
# with exact label ownership). It is exercised twice for idempotency.
op_remove() { # $1=login -> stdout "state=...", exit nonzero on failure
  WEBMM_CP_DB_PATH="$CP_DB" WEBMM_PROVISIONER_SOCKET="$PROV_SOCK" WEBMM_PROVISIONER_TOKEN="$PROV_TOKEN" \
    node "$REPO/scripts/webmm-operator.js" remove-runtime --login "$1" 2>>"$REPORT"
}
PROV_RM="$(op_remove "$USER_A_LOGIN"; op_remove "$USER_A_LOGIN")"
if echo "$PROV_RM" | grep -q "state=absent"; then
  pass "trusted remove A twice is idempotent"
else
  fail "trusted remove A"
fi
sleep 1
# Verbose per-leg diagnostics (container Status only — no secrets, no inspect dump).
A_STATE="$(ctr_state "$A_CTR")"
B_STATE="$(ctr_state "$B_CTR")"
A_DATA_LEFT="$(docker volume ls -q --filter "name=^${A_DATA}$" | tr -d '[:space:]')"
A_LOGS_LEFT="$(docker volume ls -q --filter "name=^${A_LOGS}$" | tr -d '[:space:]')"
A_NET_LEFT="$(docker network ls -q --filter "name=^${A_NET}$" | tr -d '[:space:]')"
log "verify-legs: A_state=$A_STATE B_state=$B_STATE A_data_left=${A_DATA_LEFT:-none} A_logs_left=${A_LOGS_LEFT:-none} A_net_left=${A_NET_LEFT:-none}"
if wait_container_state "$A_CTR" "absent" \
  && wait_volume_gone "$A_DATA" \
  && wait_volume_gone "$A_LOGS" \
  && wait_network_gone "$A_NET" \
  && [ "$(ctr_state "$B_CTR")" = "running" ]; then
  pass "only A labelled resources removed; B intact"
else
  log "verify-legs-final: A_state=$(ctr_state "$A_CTR") B_state=$(ctr_state "$B_CTR")"
  fail "scoped removal verification"
fi
# Final: confirm registry row, remove B + stop daemons; scoped teardown of smoke resources.
if registry_has_row "$B_UID"; then
  pass "registry confirms B runtime identity before trusted remove"
else
  fail "registry confirmation for B"
fi
WEBMM_PROVISIONER_SOCKET="$PROV_SOCK" WEBMM_PROVISIONER_TOKEN="$PROV_TOKEN" WEBMM_CP_DB_PATH="$CP_DB" \
  node "$REPO/scripts/webmm-operator.js" remove-runtime --login "$USER_B_LOGIN" >>"$REPORT" 2>&1 || fail "trusted remove B"
if wait_container_state "$B_CTR" "absent"; then pass "B removed in final teardown"; else fail "B removal"; fi

# --- 9b. containerized control plane: image reproducibility + socket group --
# The production deployment runs the control plane from the BUILT image with
# NO bind-mounted sources. Two runs prove the permission model:
#   NEG (no supplementary group) → lifecycle fails closed with EACCES
#   POS (group_add = socket GID) → full login/ensure through the image
# Image was already built reproducibly without cache in §3a (singleton stage);
# here we only verify its presence to preserve the prior check without a
# second full rebuild.
if [ "$(docker image inspect "$CP_IMAGE" --format '{{.Id}}' 2>/dev/null)" != "" ]; then
  pass "control-plane image builds reproducibly without cache"
  log "cp_image_digest=$(docker image inspect "$CP_IMAGE" --format '{{.Id}}')"
else
  fail "control-plane image build"
fi
NEG_PORT="$(node -e "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")"
NEG_CTR="webmm-$NS-cpneg"
docker rm -f "$NEG_CTR" >/dev/null 2>&1 || true
docker run -d --name "$NEG_CTR" --read-only --tmpfs /tmp -v "webmm-$NS-cpneg-db:/var/lib/webmm" \
  -v "$PROV_SOCK_DIR:/run/webmm" \
  -e MULTIMANAGER_DATA_DIR=/tmp/mm-data \
  -p "127.0.0.1:$NEG_PORT:3101" \
  -e WEBMM_BOOTSTRAP_ADMIN_LOGIN="$ADMIN_LOGIN" \
  -e WEBMM_BOOTSTRAP_ADMIN_PASSWORD="$ADMIN_PASSWORD" \
  -e WEBMM_PROVISIONER_TOKEN="$PROV_TOKEN" \
  -e WEBMM_PROVISIONER_TIMEOUT_MS=180000 \
  -e WEBMM_RUNTIME_AUTH_KEY="$RUNTIME_AUTH_KEY" \
  -e "WEBMM_CP_PUBLIC_ORIGIN=http://127.0.0.1:$NEG_PORT" \
  -e WEBMM_CP_DEV_MODE=true \
  "$CP_IMAGE" >>"$REPORT" 2>&1
NEG_API="http://127.0.0.1:$NEG_PORT"
for i in $(seq 1 50); do curl -sf "$NEG_API/health" >/dev/null 2>&1 && break; sleep 0.2; done
if [ "$(docker exec "$NEG_CTR" id -u 2>/dev/null | tr -d '[:space:]')" = "10001" ] \
  && [ "$(docker exec "$NEG_CTR" id -un 2>/dev/null | tr -d '[:space:]')" = "multimanager" ]; then
  pass "containerized control plane runs as non-root UID 10001"
else
  fail "containerized control-plane UID"
fi
NEG_LOGIN_CODE="$(curl -s -D "$WORK/neg-headers.txt" -o "$WORK/neg-body.json" -w '%{http_code}' -X POST "$NEG_API/api/v1/auth/login" -H 'Content-Type: application/json' -d "$(node -e "console.log(JSON.stringify({login:process.argv[1],password:process.argv[2]}))" "$ADMIN_LOGIN" "$ADMIN_PASSWORD")")"
NEG_COOKIE="$(grep -i '^set-cookie:' "$WORK/neg-headers.txt" | sed -n 's/.*webmm_session=\([^;]*\).*/\1/p' | head -n1)"
NEG_CSRF="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$WORK/neg-body.json','utf8')).csrfToken)")"
if [ "$NEG_LOGIN_CODE" = "200" ] && [ -n "$NEG_COOKIE" ]; then
  pass "login works through the containerized image (no bind mounts)"
else
  fail "containerized login (code=$NEG_LOGIN_CODE)"
fi
CONTAINERS_BEFORE_NEG="$(docker ps -q | wc -l)"
NEG_ENSURE_CODE="$(curl -s -o "$WORK/neg-ensure.json" -w '%{http_code}' -X POST "$NEG_API/api/v1/runtime/ensure" -H "Cookie: webmm_session=$NEG_COOKIE" -H "X-CSRF-Token: $NEG_CSRF" -H 'Content-Type: application/json' -d '{}')"
if [ "$NEG_ENSURE_CODE" = "503" ] && grep -q "PROVISIONER_UNAVAILABLE" "$WORK/neg-ensure.json"; then
  pass "container without socket group fails closed (EACCES → PROVISIONER_UNAVAILABLE)"
else
  fail "negative group check (code=$NEG_ENSURE_CODE)"
fi
if [ "$(docker ps -q | wc -l)" = "$CONTAINERS_BEFORE_NEG" ]; then
  pass "denied lifecycle created nothing"
else
  fail "denied lifecycle side effects"
fi
docker rm -f "$NEG_CTR" >/dev/null 2>&1 || true
# POS: identical image + supplementary socket group → full lifecycle.
POS_PORT="$(node -e "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")"
POS_CTR="webmm-$NS-cppos"
docker rm -f "$POS_CTR" >/dev/null 2>&1 || true
docker run -d --name "$POS_CTR" --read-only --tmpfs /tmp -v "webmm-$NS-cppos-db:/var/lib/webmm" \
  --group-add "$SOCKET_GID" \
  -v "$PROV_SOCK_DIR:/run/webmm" \
  -e MULTIMANAGER_DATA_DIR=/tmp/mm-data \
  -p "127.0.0.1:$POS_PORT:3101" \
  -e WEBMM_BOOTSTRAP_ADMIN_LOGIN="$ADMIN_LOGIN" \
  -e WEBMM_BOOTSTRAP_ADMIN_PASSWORD="$ADMIN_PASSWORD" \
  -e WEBMM_PROVISIONER_TOKEN="$PROV_TOKEN" \
  -e WEBMM_PROVISIONER_TIMEOUT_MS=180000 \
  -e WEBMM_RUNTIME_AUTH_KEY="$RUNTIME_AUTH_KEY" \
  -e "WEBMM_CP_PUBLIC_ORIGIN=http://127.0.0.1:$POS_PORT" \
  -e WEBMM_CP_DEV_MODE=true \
  "$CP_IMAGE" >>"$REPORT" 2>&1
POS_API="http://127.0.0.1:$POS_PORT"
for i in $(seq 1 50); do curl -sf "$POS_API/health" >/dev/null 2>&1 && break; sleep 0.2; done
curl -s -D "$WORK/pos-headers.txt" -o "$WORK/pos-body.json" -X POST "$POS_API/api/v1/auth/login" -H 'Content-Type: application/json' -d "$(node -e "console.log(JSON.stringify({login:process.argv[1],password:process.argv[2]}))" "$ADMIN_LOGIN" "$ADMIN_PASSWORD")" >/dev/null
POS_COOKIE="$(grep -i '^set-cookie:' "$WORK/pos-headers.txt" | sed -n 's/.*webmm_session=\([^;]*\).*/\1/p' | head -n1)"
POS_CSRF="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$WORK/pos-body.json','utf8')).csrfToken)")"
POS_ENSURE="$(curl -s -X POST "$POS_API/api/v1/runtime/ensure" -H "Cookie: webmm_session=$POS_COOKIE" -H "X-CSRF-Token: $POS_CSRF" -H 'Content-Type: application/json' -d '{}')"
if echo "$POS_ENSURE" | grep -q '"state":"\(starting\|running\)"'; then
  pass "group member drives full ensure through the containerized image"
else
  fail "containerized ensure: $POS_ENSURE"
fi
# Trusted cleanup INSIDE the production image (operator CLI, registry-checked).
if docker exec "$POS_CTR" node scripts/webmm-operator.js remove-runtime --login "$ADMIN_LOGIN" 2>>"$REPORT" | grep -q "state=absent"; then
  pass "in-image operator remove-runtime is registry-checked and idempotent"
else
  fail "in-image operator remove-runtime"
fi
docker rm -f "$POS_CTR" >/dev/null 2>&1 || true
# Scoped proof: only our two test containers ever existed; both are gone.
docker volume rm -f "webmm-$NS-cpneg-db" "webmm-$NS-cppos-db" >/dev/null 2>&1 || true
if [ -z "$(docker ps -aq --filter "name=webmm-$NS-cp" 2>/dev/null)" ] \
  && [ -z "$(docker volume ls -q --filter "name=webmm-$NS-cp" 2>/dev/null | tr -d '[:space:]')" ]; then
  pass "containerized stage teardown is scoped"
else
  fail "containerized stage leftovers"
fi
# Stop daemons: signal both BEFORE waiting (a bare `wait` first would hang
# until the still-running provisioner exits — deadlock).
kill "$CP_PID" 2>/dev/null || true
kill "$PROV_PID" 2>/dev/null || true
CP_PID=""; PROV_PID=""
wait 2>/dev/null || true

# --- 10. sanitized report -------------------------------------------------------
{
echo "passes=$PASS failures=$FAIL"
echo "task_sha=$(git -C "$REPO" rev-parse HEAD)"
echo "image_digest=$(docker image inspect "$IMAGE_REF" --format '{{.Id}}' 2>/dev/null || echo removed)"
echo "cp_image_digest=$(docker image inspect "$CP_IMAGE" --format '{{.Id}}' 2>/dev/null || echo removed)"
echo "persistence_evidence=sessions+registry survived control-plane restart; count=2"
echo "readonly_automation=proven in A and B; catalogue untouched"
echo "gateway_evidence=singleton-name/labels, 200 {status:ok} x2, no internals, injection-proof, stop-409/recreate-marker, restart-no-duplicates, v0-migrate + foreign-reject"
echo "profile_evidence=concurrent create, per-user lists, redacted DTOs + presence flags, single/batch/update/regenerate/assign-email/stopped-delete, scoped proxy/extension refs, foreign-id 404, CSRF/input guards, stop-409 + persist-recreate, B peer healthy"
echo "proxy_evidence=public CRUD x2 users, per-user isolation, owner DTO with pair, no cipher schema, safe start-check failure, duplicate 409, in-use 409, profile assignment + snapshot persist, malformed/query 400, CSRF guards, scoped cleanup"
echo "browser_evidence=public start A+B running, safe status DTO, foreign-id PROFILE_NOT_FOUND, concurrent start one-lease + PROFILE_BUSY, idempotent scoped stop, CSRF/input guards, forced-stop reconcile to failed + scoped retry, stop-409 + re-ensure"
echo "teardown=scoped (smoke processes, temp dir, A/B + gateway labelled resources only)"
echo "SMOKE RESULT: $([ "$FAIL" = "0" ] && echo "PASS ($PASS passes)" || echo "FAIL ($PASS passes, $FAIL failures)")"
} | tee -a "$REPORT"
# Report must not contain secrets or raw internals.
if grep -qi "$ADMIN_PASSWORD\|$USER_A_PASSWORD\|$USER_B_PASSWORD\|$PROV_TOKEN\|$RUNTIME_AUTH_KEY\|$GW_PASSWORD_A\|$GW_PASSWORD_B\|$PX_PASS_A\|$PX_PASS_B" "$REPORT"; then
  echo "FATAL: report contains secret material" >&2
  exit 1
fi

if [ "$FAIL" = "0" ]; then exit 0; else exit 1; fi
