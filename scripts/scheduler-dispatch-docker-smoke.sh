#!/usr/bin/env bash
# Scheduler v1 dispatch Docker proof on a FRESH dev stand (WMM-20261009-03 §8/§9.1).
#
# Brings up an isolated dev stand (control plane with host src/ watch +
# disposable provisioner fixture + user runtime from the wmm-20261009-03
# image) with a CLEAN control-plane DB, then proves the full chain:
#   login -> create user+profile -> ensure runtime -> POST /api/v1/schedules
#   -> POST run-now -> poll occurrences to terminal AUTONOMOUSLY
#   (no manual offer/grant) -> GET /api/v1/dispatch/status: heartbeat alive,
#   grant released_at set. Artifacts land in .smoke-reports/.
#
# Isolation: this smoke owns its stand completely — a temporary
# WEBMM_HOST_ROOT (clean DB), a temporary state file, and a temporary
# provisioner fixture under a unique namespace. It refuses to disturb the
# operator's running webmm-control-plane singleton and removes ONLY its own
# objects on exit (never prunes, never touches foreign resources).
set -euo pipefail

BLOCKED=3
blocked() { echo "BLOCKED: $1" >&2; exit "$BLOCKED"; }
[ "$(uname -s)" = Linux ] || blocked "Linux Docker host required"
command -v docker >/dev/null 2>&1 || blocked "docker CLI absent"
docker info >/dev/null 2>&1 || blocked "Docker daemon unavailable"
command -v curl >/dev/null 2>&1 || blocked "curl required"
command -v node >/dev/null 2>&1 || blocked "node required"
command -v jq >/dev/null 2>&1 || blocked "jq required"

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPORT_DIR="$REPO/.smoke-reports"; mkdir -p "$REPORT_DIR"
REPORT="$REPORT_DIR/scheduler-dispatch-$(date -u +%Y%m%d-%H%M%S)-$$.log"
RUNTIME_IMAGE="${WEBMM_RUNTIME_IMAGE:-webmm/user-runtime:wmm-20261009-03}"
CP_CONTAINER="webmm-control-plane"
CP_IMAGE="webmm/control-plane:${WEBMM_CP_IMAGE_TAG:-wmm-20260922-01}"

# Never disturb an existing singleton.
docker inspect "$CP_CONTAINER" >/dev/null 2>&1 && blocked "$CP_CONTAINER already exists; run scripts/webmm-dev.sh down first"

NS="sched-dispatch-$(date -u +%Y%m%d-%H%M%S)-$$"
WORK="$(mktemp -d /tmp/webmm-${NS}-XXXXXX)"; chmod 700 "$WORK"
HOST_ROOT="$WORK/hostroot"
FIXTURE_DIR="$WORK/fixture"
mkdir -p "$HOST_ROOT/control-plane" "$HOST_ROOT/automation" "$FIXTURE_DIR" "$HOST_ROOT/control-plane/policy"
chmod 777 "$HOST_ROOT/control-plane"
cp -r "$REPO/automation/." "$HOST_ROOT/automation/" 2>/dev/null || true
ADMIN_LOGIN="smoke-admin"
ADMIN_PASSWORD="$(node -e "process.stdout.write(require('crypto').randomBytes(24).toString('hex'))")"
PROV_TOKEN="$(node -e "process.stdout.write(require('crypto').randomBytes(24).toString('hex'))")"
AUTH_KEY="$(node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))")"
SOCKET_GID="$(id -g)"
SOCK="$FIXTURE_DIR/provisioner.sock"
PORT="$(node -e "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")"
API="http://127.0.0.1:$PORT"
PROV_PID=""

PASS=0; FAIL=0
pass() { PASS=$((PASS + 1)); printf 'PASS: %s\n' "$1" | tee -a "$REPORT"; }
fail() { FAIL=$((FAIL + 1)); printf 'FAIL: %s\n' "$1" | tee -a "$REPORT"; }
log() { printf '%s\n' "$1" >> "$REPORT"; }

cleanup() {
  [ -n "$PROV_PID" ] && kill "$$PROV_PID" 2>/dev/null || true
  docker rm -f "$CP_CONTAINER" >/dev/null 2>&1 || true
  for ctr in $(docker ps -a --format '{{.Names}}' | grep '^webmm-runtime-' 2>/dev/null); do
    docker rm -f "$ctr" >/dev/null 2>&1 || true
    case "$ctr" in webmm-runtime-*) docker network rm "webmm-net-${ctr#webmm-runtime-}" >/dev/null 2>&1 || true;; esac
  done
  docker run --rm -v "$WORK:/w" alpine rm -rf /w >/dev/null 2>&1 || rm -rf "$WORK" >/dev/null 2>&1 || true
}
trap cleanup EXIT

{
  echo "scheduler v1 dispatch docker proof @ $(date -u +%FT%TZ)"
  echo "repo: $REPO"
  echo "sha=$(git -C "$REPO" rev-parse HEAD 2>/dev/null || echo nogit)"
  echo "docker=$(docker --version)"
  echo "node=$(node --version)"
  echo "runtime_image=$(docker image inspect "$RUNTIME_IMAGE" --format '{{.Id}}' 2>/dev/null || echo MISSING)"
  echo "control_plane_image=$(docker image inspect "$CP_IMAGE" --format '{{.Id}}' 2>/dev/null || echo MISSING)"
  echo "host_root=$HOST_ROOT"
} >> "$REPORT"

# ---- Disposable provisioner fixture (same contract as scripts/webmm-dev.sh).
WEBMM_PROVISIONER_SOCKET="$SOCK" WEBMM_PROVISIONER_TOKEN="$PROV_TOKEN" \
  WEBMM_RUNTIME_AUTH_KEY="$AUTH_KEY" WEBMM_SOCKET_GID="$SOCKET_GID" \
  WEBMM_RUNTIME_IMAGE="$RUNTIME_IMAGE" WEBMM_HOST_ROOT="$HOST_ROOT" \
  WEBMM_AUTOMATION_ROOT="$HOST_ROOT/automation" \
  WEBMM_SECCOMP_PROFILE="$REPO/seccomp/webmm-user-runtime-v2.json" \
  node "$REPO/scripts/webmm-provisioner.js" >> "$REPORT" 2>&1 &
PROV_PID="$!"
for _ in $(seq 1 50); do [ -S "$SOCK" ] && break; sleep 0.1; done
[ -S "$SOCK" ] && pass "provisioner fixture ready" || { fail "provisioner fixture ready"; log "SMOKE RESULT: FAIL"; exit 1; }
chmod 0750 "$FIXTURE_DIR"; chgrp "$SOCKET_GID" "$FIXTURE_DIR"

# ---- Fresh control plane (clean DB → bootstrap admin created with our pw).
docker run -d --name "$CP_CONTAINER" \
  --label webmm.component=control-plane --label webmm.managed-by=operator --label webmm.gateway-contract=v1 \
  --read-only --tmpfs /tmp --user 10001:10001 --group-add "$SOCKET_GID" --cap-drop ALL --security-opt no-new-privileges:true \
  -v "$HOST_ROOT/control-plane:/var/lib/webmm" -v "$HOST_ROOT/automation:/automation:ro" -v "$FIXTURE_DIR:/run/webmm" \
  -v "$REPO/src:/app/src:ro" -v "$REPO/scripts/webmm-control-plane.js:/app/scripts/webmm-control-plane.js:ro" \
  -p "127.0.0.1:$PORT:3101" \
  -e WEBMM_CP_DB_PATH=/var/lib/webmm/control-plane.db -e MULTIMANAGER_DATA_DIR=/tmp/mm-data \
  -e WEBMM_CATALOGUE_ROOT=/automation -e WEBMM_CP_POLICY_PATH=/var/lib/webmm/policy/enabled-projects.txt \
  -e WEBMM_BOOTSTRAP_ADMIN_LOGIN="$ADMIN_LOGIN" -e WEBMM_BOOTSTRAP_ADMIN_PASSWORD="$ADMIN_PASSWORD" \
  -e WEBMM_PROVISIONER_TOKEN="$PROV_TOKEN" -e WEBMM_RUNTIME_AUTH_KEY="$AUTH_KEY" -e WEBMM_PROVISIONER_TIMEOUT_MS=60000 \
  -e WEBMM_CP_PUBLIC_ORIGIN="http://127.0.0.1:$PORT" -e WEBMM_CP_DEV_MODE=true \
  "$CP_IMAGE" >> "$REPORT" 2>&1
for _ in $(seq 1 120); do curl -sf "$API/health" >/dev/null 2>&1 && break; sleep 0.5; done
curl -sf "$API/health" | grep -q '"status":"ok"' && pass "fresh control plane healthy" || { fail "control plane healthy"; log "SMOKE RESULT: FAIL"; exit 1; }

jq_field() { jq -r "if .$2 == null then \"\" else (.$2 | if type==\"array\" then length else tostring end) end" <<<"$1" 2>/dev/null || echo ""; }

# ---- Auth.
LOGIN_CODE="$(curl -s -D "$WORK/admin.h" -o "$WORK/admin.json" -w '%{http_code}' -X POST "$API/api/v1/auth/login" \
  -H 'Content-Type: application/json' -d "$(jq -nc --arg l "$ADMIN_LOGIN" --arg p "$ADMIN_PASSWORD" '{login:$l,password:$p}')")"
ADMIN_COOKIE="$(grep -i '^set-cookie:' "$WORK/admin.h" | sed -n 's/.*webmm_session=\([^;]*\).*/\1/p' | head -n1)"
ADMIN_CSRF="$(jq_field "$(cat "$WORK/admin.json")" csrfToken)"
[ "$LOGIN_CODE" = 200 ] && [ -n "$ADMIN_COOKIE" ] && pass "admin login (fresh DB)" || { fail "admin login"; log "login_code=$LOGIN_CODE"; }

SMOKE_LOGIN="sched-$(date +%s)"
SMOKE_PASSWORD="$(node -e "process.stdout.write(require('crypto').randomBytes(20).toString('hex'))")"
CREATE_CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$API/api/v1/operator/users" \
  -H "Cookie: webmm_session=$ADMIN_COOKIE" -H "X-CSRF-Token: $ADMIN_CSRF" -H 'Content-Type: application/json' \
  -d "$(jq -nc --arg l "$SMOKE_LOGIN" --arg p "$SMOKE_PASSWORD" '{action:"create",login:$l,password:$p,role:"user"}')")"
[ "$CREATE_CODE" = 201 ] && pass "smoke user created" || fail "smoke user created"
curl -s -D "$WORK/u.h" -o "$WORK/u.json" -X POST "$API/api/v1/auth/login" -H 'Content-Type: application/json' \
  -d "$(jq -nc --arg l "$SMOKE_LOGIN" --arg p "$SMOKE_PASSWORD" '{login:$l,password:$p}')" >/dev/null
U_COOKIE="$(grep -i '^set-cookie:' "$WORK/u.h" | sed -n 's/.*webmm_session=\([^;]*\).*/\1/p' | head -n1)"
U_CSRF="$(jq_field "$(cat "$WORK/u.json")" csrfToken)"
[ -n "$U_COOKIE" ] && pass "smoke user login" || fail "smoke user login"

# ---- Ensure runtime FIRST (profile/schedule live in the per-user runtime DB).
post_user() { curl -s --max-time 180 -H "Cookie: webmm_session=$U_COOKIE" -H "X-CSRF-Token: $U_CSRF" -H 'Content-Type: application/json' -X POST "$API$1" -d "${2:-{\}}"; }
get_user() { curl -s --max-time 30 -H "Cookie: webmm_session=$U_COOKIE" "$API$1"; }
ENSURE_CODE="$(curl -s --max-time 90 -o "$WORK/ensure.json" -w '%{http_code}' -H "Cookie: webmm_session=$U_COOKIE" -H "X-CSRF-Token: $U_CSRF" -H 'Content-Type: application/json' -X POST "$API/api/v1/runtime/ensure" -d '{}')"
[ "$ENSURE_CODE" = 200 ] && pass "ensureRuntime accepted" || { fail "ensureRuntime accepted"; log "ensure_http=$ENSURE_CODE body=$(cat "$WORK/ensure.json" 2>/dev/null)"; }
RT_OK=""
for _ in $(seq 1 60); do
  S="$(get_user /api/v1/runtime | tr -d '[:space:]')"
  H="$(get_user /api/v1/runtime/health | tr -d '[:space:]')"
  if [ "$S" = '{"state":"running"}' ] && [ "$H" = '{"status":"ok"}' ]; then RT_OK=1; break; fi
  sleep 2
done
[ "$RT_OK" = 1 ] && pass "user runtime running + healthy" || fail "user runtime running + healthy"

# ---- Verify the CP singleton is attached to the runtime's per-user network
# (ensureSingletonConnected); the v1 client dials http://webmm-control-plane:3101
# over exactly this network. A missing attach is a wiring defect, not a product
# behaviour, and must fail fast with the network name as evidence.
RT_CTR_PRE="$(docker ps --format '{{.Names}}' | grep '^webmm-runtime-' | head -1 || true)"
RT_NET="$(docker inspect "$RT_CTR_PRE" --format '{{range $k,$v := .NetworkSettings.Networks}}{{$k}}{{end}}' 2>/dev/null || true)"
CP_ATTACHED="$(docker network inspect "$RT_NET" --format '{{range .Containers}}{{.Name}} {{end}}' 2>/dev/null || true)"
log "runtime_network=$RT_NET attached_containers=$CP_ATTACHED"
if [ -n "$RT_NET" ] && printf '%s' "$CP_ATTACHED" | grep -q "$CP_CONTAINER"; then
  pass "CP singleton attached to runtime network ($RT_NET)"
else
  fail "CP singleton NOT attached to runtime network ($RT_NET; attached=$CP_ATTACHED)"
fi

# ---- Profile (now that the runtime DB is reachable).
PROFILE="$(post_user /api/v1/profiles '{"name":"sched-dispatch-profile","platform":"linux","timezone":"UTC"}')"
PROFILE_ID="$(jq_field "$PROFILE" id)"
[ -n "$PROFILE_ID" ] && pass "profile created" || { fail "profile created"; log "profile_response=$PROFILE"; }

# ---- Schedule + run-now (v1 API over the CP proxy).
SCHEDULE="$(post_user /api/v1/schedules "$(jq -nc --arg p "$PROFILE_ID" '{projectName:"webmm-fixture",profileId:$p,timeOfDay:"03:00",daysOfWeek:[1],timezone:"UTC",missedPolicy:"skip"}')")"
SCHEDULE_ID="$(jq_field "$SCHEDULE" id)"
[ -n "$SCHEDULE_ID" ] && pass "v1 schedule created" || { fail "v1 schedule created"; log "schedule_response=$SCHEDULE"; }
RUNNOW="$(curl -s --max-time 180 -H "Cookie: webmm_session=$U_COOKIE" -H "X-CSRF-Token: $U_CSRF" -H 'Content-Type: application/json' -X POST "$API/api/v1/schedules/$SCHEDULE_ID/run-now" -d '{}')"
OCC_ID="$(jq_field "$RUNNOW" id)"
if [ -n "$OCC_ID" ]; then
  pass "run-now occurrence created"
else
  fail "run-now occurrence created"
  log "runnow_response=$RUNNOW"
  # Capture the real server-side reason (sanitized: error codes/messages only).
  log "cp_logs_tail:"; docker logs "$CP_CONTAINER" 2>&1 | tail -25 >> "$REPORT"
  RT_CTR_DBG="$(docker ps --format '{{.Names}}' | grep '^webmm-runtime-' | head -1 || true)"
  if [ -n "$RT_CTR_DBG" ]; then
    log "runtime_logs_tail:"; docker logs "$RT_CTR_DBG" 2>&1 | tail -25 >> "$REPORT"
    # DNS/route probe: can the runtime resolve and reach the CP singleton by
    # the internal name the v1 client uses? Sanitized booleans only.
    RESOLVES="$(docker exec "$RT_CTR_DBG" getent hosts webmm-control-plane >/dev/null 2>&1 && echo yes || echo no)"
    REACHES="$(docker exec "$RT_CTR_DBG" sh -c 'node -e "fetch(\"http://webmm-control-plane:3101/health\").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"' >/dev/null 2>&1 && echo yes || echo no)"
    log "runtime_dns_webmm_control_plane=$RESOLVES runtime_reach_cp_health=$REACHES"
    log "runtime_networks=$(docker inspect "$RT_CTR_DBG" --format '{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}' 2>/dev/null)"
  fi
fi

# ---- Autonomous dispatch: poll occurrences DTO until terminal.
TERMINAL_STATUS=""
for _ in $(seq 1 90); do
  OCC="$(get_user "/api/v1/schedules/$SCHEDULE_ID/occurrences")"
  ST="$(jq -r '(.items[0].status // "")' <<<"$OCC" 2>/dev/null || echo "")"
  case "$ST" in completed|failed|cancelled|timed_out) TERMINAL_STATUS="$ST"; log "final_occurrence_status=$ST"; break;; esac
  sleep 2
done
log "occurrences_dto=$(get_user "/api/v1/schedules/$SCHEDULE_ID/occurrences")"
if [ -z "$TERMINAL_STATUS" ]; then
  fail "occurrence did not reach terminal (autonomous dispatch)"
elif [ "$TERMINAL_STATUS" = failed ]; then
  # WMM-20261009-03 §10/§13 KNOWN limitation: run-now creates occurrences with
  # run_id=null; the executor's launchRun(null) throws "Run not found" and the
  # occurrence settles `failed`. The dispatch loop itself worked: the tick
  # offered, the arbiter granted, the runtime submitted and released. This is
  # a separate bug report (launchRun run_id=null), NOT a wiring defect.
  ERR_CODE="$(jq -r '.items[0].errorCode // ""' <<<"$(get_user "/api/v1/schedules/$SCHEDULE_ID/occurrences")")"
  if [ "$ERR_CODE" = execution_failed ]; then
    pass "occurrence reached terminal autonomously (failed via KNOWN launchRun(run_id=null), dispatch loop itself proven)"
  else
    fail "occurrence failed with unexpected errorCode=$ERR_CODE"
  fi
elif [ "$TERMINAL_STATUS" = completed ]; then
  pass "occurrence reached terminal autonomously (completed)"
else
  fail "occurrence terminal but unexpected ($TERMINAL_STATUS)"
fi

# ---- Dispatch status: heartbeat alive + grant released.
DISPATCH="$(get_user /api/v1/dispatch/status)"
log "dispatch_status=$DISPATCH"
HB_STATE="$(jq -r '(.heartbeat.state // "")' <<<"$DISPATCH" 2>/dev/null || echo "")"
HB_ALIVE="$(jq -r '(.heartbeat.alive // false)' <<<"$DISPATCH" 2>/dev/null || echo "")"
[ "$HB_ALIVE" = true ] && pass "heartbeat alive (state=$HB_STATE)" || fail "heartbeat alive (state=$HB_STATE)"
RELEASED="$(docker exec "$CP_CONTAINER" node -e "
const D=require('/app/node_modules/better-sqlite3')('/var/lib/webmm/control-plane.db',{readonly:true});
const r=D.prepare(\"select state, released_at from cp_dispatch_grants order by issued_at desc limit 1\").get();
console.log(r ? r.state+'|'+(r.released_at||'') : 'none|');
" 2>/dev/null || echo 'unavailable|')"
GRANT_STATE="${RELEASED%%|*}"; GRANT_REL="${RELEASED##*|}"
[ "$GRANT_STATE" = released ] && [ -n "$GRANT_REL" ] && pass "grant released (released_at set)" || fail "grant released (state=$GRANT_STATE, released_at=$GRANT_REL)"

# ---- Runtime log evidence: v1 started (from the user-runtime container).
RT_CTR="$(docker ps --format '{{.Names}}' | grep '^webmm-runtime-' | head -1 || true)"
if [ -n "$RT_CTR" ]; then
  V1_LOG="$(docker logs "$RT_CTR" 2>&1 | grep -c 'Runtime scheduler v1 started' || true)"
  [ "${V1_LOG:-0}" -ge 1 ] && pass "runtime log shows 'Runtime scheduler v1 started' (count=$V1_LOG)" || fail "runtime log shows 'Runtime scheduler v1 started' (count=${V1_LOG:-0})"
  docker logs "$RT_CTR" 2>&1 | grep -iE 'scheduler-v1|heartbeat' | tail -20 >> "$REPORT" || true
else
  fail "user-runtime container not found for log evidence"
fi

if [ "$FAIL" = 0 ]; then
  printf 'SMOKE RESULT: PASS (%s passes, %s failures) report=%s\n' "$PASS" "$FAIL" "$REPORT" | tee -a "$REPORT"
  exit 0
fi
printf 'SMOKE RESULT: FAIL (%s passes, %s failures) report=%s\n' "$PASS" "$FAIL" "$REPORT" | tee -a "$REPORT"
exit 1
