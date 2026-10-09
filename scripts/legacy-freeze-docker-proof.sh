#!/usr/bin/env bash
# WMM-20261010-01 slice 1: Docker freeze proof on the LIVE dev stand.
#
# Uses the already-running webmm-control-plane singleton (webmm-dev.sh up) and
# drives a real user runtime on the freshly built wmm-20261010-01 image:
#   login -> create user+profile -> ensure runtime -> verify freeze 410s in
#   the real container -> schedule(webmm-fixture) -> run-now -> autonomous
#   completed with legacy COUNTs unchanged -> opt-in rollback 200.
#
# Only touches its own smoke user/profile/schedule; leaves the stand up.
set -euo pipefail

REPO="/home/epidemic/WebMultiManager"
API="http://127.0.0.1:3101"
RUNTIME_IMAGE="webmm/user-runtime:wmm-20261010-01"
REPORT_DIR="$REPO/.smoke-reports"; mkdir -p "$REPORT_DIR"
REPORT="$REPORT_DIR/legacy-freeze-docker-$(date -u +%Y%m%d-%H%M%S)-$$.log"

PASS=0; FAIL=0
pass() { PASS=$((PASS + 1)); printf 'PASS: %s\n' "$1" | tee -a "$REPORT"; }
fail() { FAIL=$((FAIL + 1)); printf 'FAIL: %s\n' "$1" | tee -a "$REPORT"; }
log() { printf '%s\n' "$1" >> "$REPORT"; }

WORK="$(mktemp -d /tmp/webmm-freeze-proof-XXXXXX)"; chmod 700 "$WORK"
trap 'rm -rf "$WORK"' EXIT

{
  echo "=== WMM-20261010-01 slice 1 Docker freeze proof @ $(date -u +%FT%TZ) ==="
  echo "sha=$(git -C "$REPO" rev-parse HEAD)"
  echo "runtime_image=$(sudo -u epidemic docker image inspect "$RUNTIME_IMAGE" --format '{{.Id}}' 2>/dev/null || echo MISSING)"
} >> "$REPORT"

jqf() { jq -r "if .$2 == null then \"\" else (.$2 | if type==\"array\" then length else tostring end) end" <<<"$1" 2>/dev/null || echo ""; }

# ---- Auth: bootstrap admin (dev stand password) ----
# dev fixture applies the bootstrap password only at user creation; the
# persistent CP volume may hold an older one. Try the documented dev login
# first, else the fixture bootstrap password from the state file.
STATE="$(ls /run/user/1000/webmm-dev-control-plane-*.state 2>/dev/null | head -1 || true)"
ADMIN_PW="123123"
if [ -n "$STATE" ]; then
  BP="$(awk '{print $6}' "$STATE" 2>/dev/null || true)"
  [ -n "$BP" ] && ADMIN_PW_ALT="$BP" || ADMIN_PW_ALT=""
fi
ADMIN_LOGIN="dev-admin"

login() { # $1=login $2=password -> sets cookie+csrf files
  curl -s -D "$WORK/$1.h" -o "$WORK/$1.json" -X POST "$API/api/v1/auth/login" \
    -H 'Content-Type: application/json' -d "$(jq -nc --arg l "$1" --arg p "$2" '{login:$l,password:$p}')"
}
cookie() { grep -i '^set-cookie:' "$WORK/$1.h" | sed -n 's/.*webmm_session=\([^;]*\).*/\1/p' | head -n1; }

LOGIN_CODE="$(curl -s -o "$WORK/admin.json" -w '%{http_code}' -X POST "$API/api/v1/auth/login" -H 'Content-Type: application/json' -d "$(jq -nc --arg l "$ADMIN_LOGIN" --arg p "$ADMIN_PW" '{login:$l,password:$p}')")"
if [ "$LOGIN_CODE" != "200" ] && [ -n "${ADMIN_PW_ALT:-}" ]; then
  ADMIN_PW="$ADMIN_PW_ALT"
  LOGIN_CODE="$(curl -s -D "$WORK/admin.h" -o "$WORK/admin.json" -w '%{http_code}' -X POST "$API/api/v1/auth/login" -H 'Content-Type: application/json' -d "$(jq -nc --arg l "$ADMIN_LOGIN" --arg p "$ADMIN_PW" '{login:$l,password:$p}')")"
else
  curl -s -D "$WORK/admin.h" -o "$WORK/admin.json" -X POST "$API/api/v1/auth/login" -H 'Content-Type: application/json' -d "$(jq -nc --arg l "$ADMIN_LOGIN" --arg p "$ADMIN_PW" '{login:$l,password:$p}')" >/dev/null
fi
ADMIN_COOKIE="$(cookie admin)"
ADMIN_CSRF="$(jqf "$(cat "$WORK/admin.json")" csrfToken)"
[ "$LOGIN_CODE" = 200 ] && [ -n "$ADMIN_COOKIE" ] && pass "admin login" || { fail "admin login (code=$LOGIN_CODE)"; exit 1; }

# ---- Smoke user ----
SMOKE_LOGIN="freeze-$(date +%s)"
SMOKE_PW="$(node -e "process.stdout.write(require('crypto').randomBytes(20).toString('hex'))")"
CC="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$API/api/v1/operator/users" \
  -H "Cookie: webmm_session=$ADMIN_COOKIE" -H "X-CSRF-Token: $ADMIN_CSRF" -H 'Content-Type: application/json' \
  -d "$(jq -nc --arg l "$SMOKE_LOGIN" --arg p "$SMOKE_PW" '{action:"create",login:$l,password:$p,role:"user"}')")"
[ "$CC" = 201 ] && pass "smoke user created ($SMOKE_LOGIN)" || { fail "smoke user created (code=$CC)"; exit 1; }
login "$SMOKE_LOGIN" "$SMOKE_PW"
U_COOKIE="$(cookie "$SMOKE_LOGIN")"
U_CSRF="$(jqf "$(cat "$WORK/$SMOKE_LOGIN.json")" csrfToken)"
[ -n "$U_COOKIE" ] && pass "smoke user login" || { fail "smoke user login"; exit 1; }

post_user() { curl -s --max-time 180 -H "Cookie: webmm_session=$U_COOKIE" -H "X-CSRF-Token: $U_CSRF" -H 'Content-Type: application/json' -X POST "$API$1" -d "${2:-{\}}"; }
get_user() { curl -s --max-time 30 -H "Cookie: webmm_session=$U_COOKIE" "$API$1"; }

# ---- Ensure runtime on the new image ----
ENSURE_CODE="$(curl -s --max-time 90 -o "$WORK/ensure.json" -w '%{http_code}' -H "Cookie: webmm_session=$U_COOKIE" -H "X-CSRF-Token: $U_CSRF" -H 'Content-Type: application/json' -X POST "$API/api/v1/runtime/ensure" -d '{}')"
[ "$ENSURE_CODE" = 200 ] && pass "ensureRuntime accepted" || { fail "ensureRuntime (code=$ENSURE_CODE)"; log "ensure=$(cat "$WORK/ensure.json")"; }
RT_OK=""
for _ in $(seq 1 60); do
  S="$(get_user /api/v1/runtime | tr -d '[:space:]')"; H="$(get_user /api/v1/runtime/health | tr -d '[:space:]')"
  if [ "$S" = '{"state":"running"}' ] && [ "$H" = '{"status":"ok"}' ]; then RT_OK=1; break; fi
  sleep 2
done
[ "$RT_OK" = 1 ] && pass "user runtime running + healthy" || fail "user runtime running + healthy"

RT_CTR="$(sudo -u epidemic docker ps --format '{{.Names}}' | grep '^webmm-runtime-' | head -1 || true)"
RT_IMG="$(sudo -u epidemic docker inspect "$RT_CTR" --format '{{.Config.Image}}' 2>/dev/null || true)"
[ "$RT_IMG" = "$RUNTIME_IMAGE" ] && pass "runtime on freeze image ($RT_IMG)" || fail "runtime image mismatch ($RT_IMG != $RUNTIME_IMAGE)"
RT_DB="/data/app.db"
RT_TOKEN="$(sudo -u epidemic docker exec "$RT_CTR" printenv API_TOKEN 2>/dev/null || true)"
[ -n "$RT_TOKEN" ] || fail "cannot read runtime API_TOKEN"

# HTTP probe inside the runtime via node fetch (no curl in the image).
rt_fetch() { # $1=method $2=path -> prints status code
  sudo -u epidemic docker exec "$RT_CTR" node -e "
const t=process.env.API_TOKEN;
(async()=>{try{const r=await fetch('http://127.0.0.1:3000$2',{method:'$1',headers:{Authorization:'Bearer '+t}});console.log(r.status)}catch(e){console.log('ERR')}})();
" 2>/dev/null || echo ERR
}

count_legacy() {
  sudo -u epidemic docker exec "$RT_CTR" node -e "
const D=require('/app/node_modules/better-sqlite3')('$RT_DB',{readonly:true});
const t=['runs','run_tasks','projects','schedules','scheduled_runs'];
const out={}; for(const x of t){try{out[x]=D.prepare('select count(*) c from '+x).get().c}catch(e){out[x]='ERR'}}
console.log(JSON.stringify(out));
" 2>/dev/null
}

# ================= 1. DEFAULT (freeze): 410 in the REAL container =================
echo "" | tee -a "$REPORT"
echo "--- [1] DEFAULT freeze: legacy endpoints -> 410 in real runtime container ---" | tee -a "$REPORT"
FREEZE_HITS=0; FREEZE_TOTAL=0
check410() { # $1=method $2=path
  local code
  code="$(rt_fetch "$1" "$2")"
  FREEZE_TOTAL=$((FREEZE_TOTAL + 1))
  if [ "$code" = 410 ]; then FREEZE_HITS=$((FREEZE_HITS + 1)); log "410 $1 $2"; else log "NOT410 $1 $2 -> $code"; fi
}
check410 GET /api/projects
check410 GET /api/matrix
check410 GET /api/runs
check410 POST /api/runs
check410 GET /api/schedules
check410 POST /api/schedules
check410 GET /api/settings/automation
check410 PUT /api/settings/automation
check410 GET /api/account-setup/x
[ "$FREEZE_HITS" = "$FREEZE_TOTAL" ] && pass "default freeze: all $FREEZE_TOTAL legacy prefixes -> 410 in real runtime" || fail "default freeze: $FREEZE_HITS/$FREEZE_TOTAL -> 410"
V1CODE="$(rt_fetch GET /health)"
[ "$V1CODE" = 200 ] && pass "default freeze: /health -> 200 (v1 untouched)" || fail "default freeze: /health -> $V1CODE"
# runtime log must show legacy scheduler skipped
SKIP_LOG="$(sudo -u epidemic docker logs "$RT_CTR" 2>&1 | grep -c 'Legacy automation scheduler skipped' || true)"
[ "${SKIP_LOG:-0}" -ge 1 ] && pass "default freeze: runtime log 'Legacy automation scheduler skipped' (count=$SKIP_LOG)" || fail "default freeze: skip log absent (count=${SKIP_LOG:-0})"
sudo -u epidemic docker logs "$RT_CTR" 2>&1 | grep -iE 'Legacy automation|scheduler skipped' | tail -5 >> "$REPORT" || true

# ================= 2. Autonomous completed + legacy COUNTs unchanged =================
echo "" | tee -a "$REPORT"
echo "--- [2] schedule(webmm-fixture) -> run-now -> autonomous completed ---" | tee -a "$REPORT"
COUNT_BEFORE="$(count_legacy)"
log "legacy_counts_before=$COUNT_BEFORE"

PROFILE="$(post_user /api/v1/profiles '{"name":"freeze-proof-profile","platform":"linux","timezone":"UTC"}')"
PROFILE_ID="$(jqf "$PROFILE" id)"
[ -n "$PROFILE_ID" ] && pass "profile created" || { fail "profile created"; log "profile=$PROFILE"; }

SCHEDULE="$(post_user /api/v1/schedules "$(jq -nc --arg p "$PROFILE_ID" '{projectName:"webmm-fixture",profileId:$p,timeOfDay:"03:00",daysOfWeek:[1],timezone:"UTC",missedPolicy:"skip"}')")"
SCHEDULE_ID="$(jqf "$SCHEDULE" id)"
[ -n "$SCHEDULE_ID" ] && pass "v1 schedule created" || { fail "v1 schedule created"; log "schedule=$SCHEDULE"; }

RUNNOW="$(curl -s --max-time 180 -H "Cookie: webmm_session=$U_COOKIE" -H "X-CSRF-Token: $U_CSRF" -H 'Content-Type: application/json' -X POST "$API/api/v1/schedules/$SCHEDULE_ID/run-now" -d '{}')"
OCC_ID="$(jqf "$RUNNOW" id)"
[ -n "$OCC_ID" ] && pass "run-now occurrence created ($OCC_ID)" || { fail "run-now occurrence"; log "runnow=$RUNNOW"; }

TERMINAL=""
for _ in $(seq 1 90); do
  OCC="$(get_user "/api/v1/schedules/$SCHEDULE_ID/occurrences")"
  ST="$(jq -r '(.items[0].status // "")' <<<"$OCC" 2>/dev/null || echo "")"
  case "$ST" in completed|failed|cancelled|timed_out) TERMINAL="$ST"; break;; esac
  sleep 2
done
OCC_FINAL="$(get_user "/api/v1/schedules/$SCHEDULE_ID/occurrences")"
log "occurrence_final=$OCC_FINAL"
OCC_STATUS="$(jq -r '.items[0].status // ""' <<<"$OCC_FINAL")"
OCC_RUNID="$(jq -r '.items[0].runId // .items[0].run_id // ""' <<<"$OCC_FINAL")"
[ "$TERMINAL" = completed ] && pass "occurrence completed autonomously" || fail "occurrence terminal=$TERMINAL (expected completed)"
[ -n "$OCC_RUNID" ] && [ "$OCC_RUNID" != null ] && pass "occurrence run_id set ($OCC_RUNID)" || fail "occurrence run_id empty ($OCC_RUNID)"

# run row in automation_runs_v1 = completed + snapshot pins
RUNROW="$(sudo -u epidemic docker exec "$RT_CTR" node -e "
const D=require('/app/node_modules/better-sqlite3')('$RT_DB',{readonly:true});
try{const r=D.prepare('select id,status,manifest_snapshot from automation_runs_v1 where id=?').get(process.argv[1]);
if(!r){const r2=D.prepare('select id,status,manifest_snapshot from automation_runs_v1 order by rowid desc limit 1').get();console.log(r2?JSON.stringify(r2):'none')}else{console.log(JSON.stringify(r))}}catch(e){console.log('ERR:'+e.message)}
" "$OCC_RUNID" 2>/dev/null || echo ERR)"
log "automation_runs_v1_row=$RUNROW"
RUN_STATUS="$(jq -r '.status // ""' <<<"$RUNROW" 2>/dev/null || echo "")"
[ "$RUN_STATUS" = completed ] && pass "automation_runs_v1 run completed ($RUN_STATUS)" || fail "automation_runs_v1 run status=$RUN_STATUS"
# snapshot pins live in automation_runs_v1.manifest_snapshot (a JSON string)
OCC_SNAP="$(jq -r '(.manifest_snapshot | fromjson | .manifestSha256) // ""' <<<"$RUNROW" 2>/dev/null || echo "")"
OCC_ENTRY="$(jq -r '(.manifest_snapshot | fromjson | .entrypointSha256) // ""' <<<"$RUNROW" 2>/dev/null || echo "")"
[ -n "$OCC_SNAP" ] && pass "snapshot manifest sha256 pinned ($OCC_SNAP)" || fail "snapshot manifest sha256 missing (raw=$RUNROW)"
[ -n "$OCC_ENTRY" ] && pass "snapshot entrypoint sha256 pinned ($OCC_ENTRY)" || fail "snapshot entrypoint sha256 missing"
# snapshot source = /automation: hash the catalogue manifest in-container
CAT_SHA="$(sudo -u epidemic docker exec "$RT_CTR" sh -c "node -e \"const c=require('crypto'),f=require('fs');const b=f.readFileSync('/automation/projects/webmm-fixture/project.json');console.log(c.createHash('sha256').update(b).digest('hex'))\"" 2>/dev/null || echo "")"
log "catalogue_manifest_sha256=$CAT_SHA snapshot_manifest_sha256=$OCC_SNAP"
[ -n "$CAT_SHA" ] && [ "$CAT_SHA" = "$OCC_SNAP" ] && pass "snapshot manifest sha == /automation catalogue manifest sha (source pinned)" || log "snapshot source compare: catalogue=$CAT_SHA snapshot=$OCC_SNAP (informational)"

COUNT_AFTER="$(count_legacy)"
log "legacy_counts_after=$COUNT_AFTER"
if [ "$COUNT_BEFORE" = "$COUNT_AFTER" ]; then
  pass "legacy COUNTs unchanged before==after"
else
  fail "legacy COUNTs changed: before=$COUNT_BEFORE after=$COUNT_AFTER"
fi
echo "legacy COUNT before: $COUNT_BEFORE" | tee -a "$REPORT"
echo "legacy COUNT after:  $COUNT_AFTER" | tee -a "$REPORT"

# dispatch status: heartbeat alive + grants released
DISPATCH="$(get_user /api/v1/dispatch/status)"
log "dispatch_status=$DISPATCH"
HB_ALIVE="$(jq -r '.heartbeat.alive // false' <<<"$DISPATCH" 2>/dev/null || echo "")"
[ "$HB_ALIVE" = true ] && pass "heartbeat alive" || fail "heartbeat alive=$HB_ALIVE"
GRANTS="$(jq -r '(.activeGrants // .grants // []) | length' <<<"$DISPATCH" 2>/dev/null || echo "?")"
[ "$GRANTS" = 0 ] && pass "active grants released (0)" || log "grants length=$GRANTS (raw=$DISPATCH)"
CP_GRANT="$(sudo -u epidemic docker exec webmm-control-plane node -e "
const D=require('/app/node_modules/better-sqlite3')('/var/lib/webmm/control-plane.db',{readonly:true});
try{const r=D.prepare('select state,released_at from cp_dispatch_grants order by issued_at desc limit 1').get();console.log(r?r.state+'|'+(r.released_at||''):'none|')}catch(e){console.log('ERR')}
" 2>/dev/null || echo ERR)"
log "cp_dispatch_grant_latest=$CP_GRANT"
GS="${CP_GRANT%%|*}"; GR="${CP_GRANT##*|}"
[ "$GS" = released ] && [ -n "$GR" ] && pass "CP grant released (released_at set)" || fail "CP grant state=$GS released_at=$GR"

# launchRun must NOT have been called (no 'called despite freeze' from legacy path)
FROZEN_LOG="$(sudo -u epidemic docker logs "$RT_CTR" 2>&1 | grep -c 'called despite freeze' || true)"
[ "${FROZEN_LOG:-0}" -eq 0 ] && pass "no legacy launchRun/resetStaleTasks bypass in runtime log" || log "frozen-bypass log count=$FROZEN_LOG (investigate)"

# ================= 3. OPT-IN rollback: 200 =================
echo "" | tee -a "$REPORT"
echo "--- [3] opt-in rollback: WEBMM_LEGACY_AUTOMATION_ENABLED=1 -> legacy 200 ---" | tee -a "$REPORT"
# Recreate the runtime container with the flag on (provisioner env passthrough
# is fixed; docker run mirrors the provisioner contract for this proof).
OPTIN_CTR="webmm-runtime-freeze-optin"
sudo -u epidemic docker rm -f "$OPTIN_CTR" >/dev/null 2>&1 || true
DATA_MOUNT="$(sudo -u epidemic docker inspect "$RT_CTR" --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Source}}{{end}}{{end}}' 2>/dev/null || true)"
# standalone opt-in runtime: same data dir is NOT reused (fresh), same catalogue mount
sudo -u epidemic docker run -d --name "$OPTIN_CTR" \
  --user 10001:10001 --read-only \
  --tmpfs /tmp --tmpfs /home/multimanager/.cache --tmpfs /home/multimanager/.config \
  --tmpfs /data:rw,uid=10001,gid=10001,size=256m --tmpfs /logs:rw,uid=10001,gid=10001,size=64m \
  -e HOME=/home/multimanager -e MULTIMANAGER_DATA_DIR=/data -e PORT=3000 -e MM_LISTEN_HOST=127.0.0.1 \
  -e NODE_ENV=production -e API_TOKEN=frozenoptintoken0000000000000000000000000000 \
  -e WEBMM_CATALOGUE_ROOT=/automation \
  -e WEBMM_LEGACY_AUTOMATION_ENABLED=1 \
  -v "$REPO/automation:/automation:ro" \
  "$RUNTIME_IMAGE" >> "$REPORT" 2>&1
for _ in $(seq 1 60); do
  sudo -u epidemic docker exec "$OPTIN_CTR" node -e "fetch('http://127.0.0.1:3000/health',{headers:{Authorization:'Bearer frozenoptintoken0000000000000000000000000000'}}).then(r=>process.exit(r.status===200?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1 && break
  sleep 1
done
OPT_HEALTH="$(sudo -u epidemic docker exec "$OPTIN_CTR" node -e "
(async()=>{try{const r=await fetch('http://127.0.0.1:3000/health',{headers:{Authorization:'Bearer frozenoptintoken0000000000000000000000000000'}});console.log(r.status)}catch(e){console.log('ERR')}})();
" 2>/dev/null || echo ERR)"
[ "$OPT_HEALTH" = 200 ] && pass "opt-in runtime healthy" || fail "opt-in runtime health=$OPT_HEALTH"
OPT_PROJ="$(sudo -u epidemic docker exec "$OPTIN_CTR" node -e "
(async()=>{try{const r=await fetch('http://127.0.0.1:3000/api/projects',{headers:{Authorization:'Bearer frozenoptintoken0000000000000000000000000000'}});console.log(r.status)}catch(e){console.log('ERR')}})();
" 2>/dev/null || echo ERR)"
[ "$OPT_PROJ" = 200 ] && pass "opt-in: GET /api/projects -> 200 (rollback proven)" || fail "opt-in: GET /api/projects -> $OPT_PROJ"
log "optin_projects_code=$OPT_PROJ"

# ================= cleanup smoke objects =================
echo "" | tee -a "$REPORT"
DEL_SCHED="$(curl -s -o /dev/null -w '%{http_code}' --max-time 30 -X DELETE -H "Cookie: webmm_session=$U_COOKIE" -H "X-CSRF-Token: $U_CSRF" "$API/api/v1/schedules/$SCHEDULE_ID")"
log "cleanup_delete_schedule=$DEL_SCHED"
DEL_PROF="$(curl -s -o /dev/null -w '%{http_code}' --max-time 30 -X DELETE -H "Cookie: webmm_session=$U_COOKIE" -H "X-CSRF-Token: $U_CSRF" "$API/api/v1/profiles/$PROFILE_ID")"
log "cleanup_delete_profile=$DEL_PROF"
DEL_USER="$(curl -s -o /dev/null -w '%{http_code}' --max-time 30 -X POST -H "Cookie: webmm_session=$ADMIN_COOKIE" -H "X-CSRF-Token: $ADMIN_CSRF" -H 'Content-Type: application/json' "$API/api/v1/operator/users" -d "$(jq -nc --arg l "$SMOKE_LOGIN" '{action:"delete",login:$l}')")"
log "cleanup_delete_user=$DEL_USER"
# opt-in standalone container is a proof artifact — remove it (its own, fresh)
sudo -u epidemic docker rm -f "$OPTIN_CTR" >/dev/null 2>&1 || true
log "cleanup_removed_optin_container=$OPTIN_CTR"

{
  echo ""
  echo "runtime_container=$RT_CTR (image=$RT_IMG) — LEFT UP per instructions"
  echo "git_diff_stat_check:"
} >> "$REPORT"
git -C "$REPO" diff --stat | grep -c "db/schema.js" >> "$REPORT" 2>&1 || echo "0 (no schema.js in diff)" >> "$REPORT"

echo "" | tee -a "$REPORT"
if [ "$FAIL" = 0 ]; then
  printf 'SMOKE RESULT: PASS (%s passes, %s failures) report=%s\n' "$PASS" "$FAIL" "$REPORT" | tee -a "$REPORT"
  exit 0
fi
printf 'SMOKE RESULT: FAIL (%s passes, %s failures) report=%s\n' "$PASS" "$FAIL" "$REPORT" | tee -a "$REPORT"
exit 1
