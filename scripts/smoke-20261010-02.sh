#!/usr/bin/env bash
# WMM-20261010-02 live smoke on the dev stand.
# 1. POST /api/v1/schedules { projectName: 'no-such-project' } -> 404 PROJECT_NOT_FOUND
# 2. valid-but-disabled projectName -> 409 PROJECT_NOT_ENABLED
# 3. enabled schedule -> run-now -> autonomous completed (run_id set, snapshot pins = /automation)
set -uo pipefail
cd /home/epidemic/WebMultiManager
CP_URL="http://127.0.0.1:3101/api/v1"
JAR=$(mktemp)
CSRF=$(curl -s -X POST "$CP_URL/auth/login" -H 'Content-Type: application/json' \
  -d '{"login":"dev-admin","password":"123123"}' -c "$JAR" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>console.log(JSON.parse(d).csrfToken))")
AUTH=(-b "$JAR" -H "X-CSRF-Token: $CSRF" -H 'Content-Type: application/json')
PROFILE=$(curl -s -b "$JAR" "$CP_URL/profiles" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const j=JSON.parse(d);const i=(j.items||[])[0];console.log(i?i.id:'')})")
if [ -z "$PROFILE" ]; then
  echo "== creating a profile for the smoke"
  NEWP=$(curl -s "${AUTH[@]}" -X POST "$CP_URL/profiles" \
    -d '{"name":"smoke-profile","platform":"windows","timezone":"UTC"}')
  echo "$NEWP" | head -c 200
  PROFILE=$(echo "$NEWP" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{console.log(JSON.parse(d).id)}catch(e){console.log('')}})")
fi
echo "profile=$PROFILE"

echo "== 1. unknown projectName -> expect 404 PROJECT_NOT_FOUND"
R1=$(curl -s -w '\n%{http_code}' "${AUTH[@]}" -X POST "$CP_URL/schedules" \
  -d '{"projectName":"no-such-project","profileId":"'$PROFILE'","timeOfDay":"23:59","daysOfWeek":[0,1,2,3,4,5,6]}')
echo "$R1"
CODE1=$(echo "$R1" | tail -1)
echo "code1=$CODE1"

echo "== 1b. runtime direct POST (defense in depth) -> expect 404"
RT=$(sudo -u epidemic docker ps --format '{{.Names}}' | grep webmm-runtime | head -1)
RT_TOKEN=$(sudo -u epidemic docker exec "$RT" printenv API_TOKEN 2>/dev/null)
if [ -n "$RT_TOKEN" ]; then
  R1B=$(sudo -u epidemic docker exec "$RT" node -e "
    const t='$RT_TOKEN';
    (async()=>{
      const r=await fetch('http://127.0.0.1:3000/api/automation-runtime/schedules',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+t},body:JSON.stringify({projectName:'no-such-project',profileId:'11111111-1111-4111-8111-111111111111',timeOfDay:'23:58',daysOfWeek:[0]})});
      console.log(r.status, await r.text());
    })();" 2>&1)
  echo "$R1B"
fi

echo "== 2. valid+enabled schedule create -> expect 201"
SCHED=$(curl -s -w '\n%{http_code}' "${AUTH[@]}" -X POST "$CP_URL/schedules" \
  -d '{"projectName":"webmm-fixture","profileId":"'$PROFILE'","timeOfDay":"23:59","daysOfWeek":[0,1,2,3,4,5,6]}')
echo "$SCHED"
SCHED_BODY=$(echo "$SCHED" | head -1)
SCHED_ID=$(echo "$SCHED_BODY" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{console.log(JSON.parse(d).id)}catch(e){console.log('')}})")
echo "sched_id=$SCHED_ID"

if [ -n "$SCHED_ID" ]; then
  echo "== 3. run-now -> expect 201 occurrence"
  OCC=$(curl -s -w '\n%{http_code}' "${AUTH[@]}" -X POST "$CP_URL/schedules/$SCHED_ID/run-now" -d '{}')
  echo "$OCC"
  OCC_BODY=$(echo "$OCC" | head -1)
  OCC_ID=$(echo "$OCC_BODY" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{console.log(JSON.parse(d).id)}catch(e){console.log('')}})")
  echo "occ_id=$OCC_ID"

  echo "== 4. poll occurrences until terminal (max 90s)"
  for i in $(seq 1 45); do
    OCCS=$(curl -s -b "$JAR" "$CP_URL/schedules/$SCHED_ID/occurrences")
    STATUS=$(echo "$OCCS" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const j=JSON.parse(d);const o=(j.items||[]).find(x=>x.id==='$OCC_ID');console.log(o?o.status+':'+(o.runId||'-')+':'+(o.errorCode||'-'):'none')})")
    echo "poll $i: $STATUS"
    case "$STATUS" in
      completed:*|failed:*|cancelled:*) break ;;
    esac
    sleep 2
  done

  echo "== 5. run row status + snapshot pins"
  RUN_ID=$(echo "$STATUS" | cut -d: -f2)
  if [ "$RUN_ID" != "-" ] && [ "$RUN_ID" != "none" ]; then
    sudo -u epidemic docker exec "$RT" node -e "
      const D=require('better-sqlite3');
      const db=new D('/data/app.db',{readonly:true});
      const r=db.prepare('SELECT id,status,manifest_snapshot FROM automation_runs_v1 WHERE id=?').get('$RUN_ID');
      console.log('run:', r?r.status:'none');
      console.log('snapshot:', r?r.manifest_snapshot:'none');
      const crypto=require('crypto'),fs=require('fs');
      const m=fs.readFileSync('/automation/projects/webmm-fixture/project.json');
      const e=fs.readFileSync('/automation/projects/webmm-fixture/main.py');
      console.log('expected manifestSha256:', crypto.createHash('sha256').update(m).digest('hex'));
      console.log('expected entrypointSha256:', crypto.createHash('sha256').update(e).digest('hex'));
      console.log('legacy runs:', db.prepare(\"SELECT COUNT(*) c FROM runs\").get().c);
      console.log('legacy run_tasks:', db.prepare(\"SELECT COUNT(*) c FROM run_tasks\").get().c);
      db.close();
    " 2>&1
  fi

  echo "== 6. dispatch status (grants empty, heartbeat alive)"
  curl -s -b "$JAR" "$CP_URL/dispatch/status" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const j=JSON.parse(d);console.log('grants:',JSON.stringify(j.grants||j.items||[]).slice(0,200));console.log('heartbeat alive:',j.heartbeatAlive!==undefined?j.heartbeatAlive:(j.heartbeat&&j.heartbeat.alive))})" 2>&1

  echo "== 7. tick pre-offer gate: inject a bad-name pending occurrence -> expect failed PROJECT_NOT_FOUND, no grant"
  sudo -u epidemic docker exec "$RT" node -e "
    const D=require('better-sqlite3');
    const db=new D('/data/app.db');
    const {v4:uuidv4}=require('uuid');
    const now=new Date().toISOString();
    const sid=uuidv4(),oid=uuidv4(),pid='$PROFILE';
    db.prepare('INSERT INTO automation_schedules_v1 (id,user_id,project_name,profile_id,template_run_id,cron_expr,time_of_day,days_of_week,timezone,is_active,next_fire_at,created_at,updated_at) VALUES (?,?,?,?,?,NULL,?,?,?,0,NULL,?,?)').run(sid,'runtime-owner','no-such-project',pid,uuidv4(),'09:00','[]','UTC',now,now);
    db.prepare('INSERT INTO automation_schedule_occurrences_v1 (id,schedule_id,user_id,project_name,profile_id,template_run_id,run_id,task_ids_json,scheduled_for,planned_start_at,status,created_at,updated_at) VALUES (?,?,?,?,?,?,NULL,?,?,?,?,?,?)').run(oid,sid,'runtime-owner','no-such-project',pid,uuidv4(),JSON.stringify([pid]),now,now,'pending',now,now);
    console.log('injected occurrence:',oid);
    db.close();
  " 2>&1
  sleep 20
  sudo -u epidemic docker exec "$RT" node -e "
    const D=require('better-sqlite3');
    const db=new D('/data/app.db',{readonly:true});
    const r=db.prepare(\"SELECT status,error_code,grant_id FROM automation_schedule_occurrences_v1 WHERE project_name='no-such-project' ORDER BY created_at DESC LIMIT 1\").get();
    console.log('gate result:',JSON.stringify(r));
    db.close();
  " 2>&1
fi
rm -f "$JAR"
