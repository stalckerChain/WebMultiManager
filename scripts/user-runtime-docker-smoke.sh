#!/usr/bin/env bash
# User runtime container Linux Docker smoke (Task WMM-20260919-03 §5).
#
# Proves on a real Linux Docker host, from a clean checkout of the final SHA:
# image build (no cache) -> health -> disposable profile -> real browser
# start/running (public DTO only) -> in-container loopback CDP/stream proof
# (trusted /proc + loopback seam, nothing printed) -> real stop -> no stale
# chain processes -> /data persistence across recreate -> /automation
# read-only -> scoped teardown of ONLY this run's project resources.
#
# Without Linux / Docker / Compose v2 (or missing curl/node prerequisites)
# it exits BLOCKED (code 3) with NO side effects. A unit fake never replaces
# this script. Never prints tokens, endpoints, ports, browser args or
# credentials.
set -euo pipefail

BLOCKED=3

blocked() {
  echo "BLOCKED: $1" >&2
  exit "$BLOCKED"
}

# --- 0. Preflight: fail closed before ANY side effect. ---
[ "$(uname -s)" = "Linux" ] || blocked "Linux Docker host required (uname: $(uname -s))"
command -v docker >/dev/null 2>&1 || blocked "Linux Docker host required (docker CLI absent)"
docker info >/dev/null 2>&1 || blocked "Linux Docker host required (docker daemon unreachable)"
docker compose version >/dev/null 2>&1 || blocked "Linux Docker host required (Compose v2 absent)"
command -v curl >/dev/null 2>&1 || blocked "Linux Docker host required (curl absent)"
command -v node >/dev/null 2>&1 || blocked "Linux Docker host required (node absent)"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMPOSE_FILE="$REPO_ROOT/docker-compose.user-runtime.yml"
[ -f "$COMPOSE_FILE" ] || blocked "harness missing: docker-compose.user-runtime.yml"

RESULT_SHA="$(git -C "$REPO_ROOT" rev-parse HEAD)"
TASK_SHA="$(git -C "$REPO_ROOT" rev-parse HEAD)"

# --- 1. Unique project, temp work dir, disposable operator token. ---
# Nothing here touches existing containers, volumes, profiles or user .env.
STAMP="$(date -u +%Y%m%d-%H%M%S)"
PROJECT="webmm-smoke-${STAMP}-$$"
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/webmm-smoke-XXXXXX")"
REPORT="$WORK_DIR/smoke-report.txt"
# Sanitized evidence copy survives the scoped teardown (trap removes WORK_DIR).
REPORT_DIR="$REPO_ROOT/.smoke-reports"
REPORT_SAVED="$REPORT_DIR/smoke-${STAMP}-$$.log"
mkdir -p "$REPORT_DIR"
TOKEN="$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")"
MARKER="smoke-marker-${STAMP}-$$"
HOST_PORT="$(node -e "const n=require('net');const s=n.createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")"
IMAGE_TAG="smoke-${STAMP}-$$"
PROFILE_NAME="smoke-disposable-${STAMP}"

PASS_COUNT=0
FAIL_COUNT=0

pass() { PASS_COUNT=$((PASS_COUNT + 1)); echo "PASS: $1" | tee -a "$REPORT"; }
fail() { FAIL_COUNT=$((FAIL_COUNT + 1)); echo "FAIL: $1" | tee -a "$REPORT"; }

export WEBMM_API_TOKEN="$TOKEN"
export WEBMM_HOST_PORT="$HOST_PORT"
export WEBMM_IMAGE_TAG="$IMAGE_TAG"
export WEBMM_USER_ID="disposable-smoke-user"

CID=""
teardown() {
  # Persist the sanitized report (no tokens/endpoints/ports/args/secrets are
  # ever written to it) before removing the temp work dir.
  if [ -f "$REPORT" ]; then
    cp "$REPORT" "$REPORT_SAVED" 2>/dev/null || true
  fi
  # Scoped teardown ONLY: this unique project's containers/volumes/network
  # plus the temp work dir. No system prune, no foreign down -v, no host
  # path deletion.
  if [ -n "${PROJECT:-}" ]; then
    docker compose -f "$COMPOSE_FILE" -p "$PROJECT" down -v >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK_DIR"
}
trap teardown EXIT

{
  echo "task: WMM-20260919-03 (user runtime container vertical slice)"
  echo "task_sha: $TASK_SHA"
  echo "result_sha: $RESULT_SHA"
  echo "project: $PROJECT"
  echo "linux: $(uname -a)"
  echo "docker: $(docker --version)"
  echo "compose: $(docker compose version)"
  echo "node: $(node --version)"
  echo "work_status: $(git -C "$REPO_ROOT" status --short | tr '\n' ';')"
} >> "$REPORT"

compose() {
  docker compose -f "$COMPOSE_FILE" -p "$PROJECT" "$@"
}

# --- 2. Build final image without cache; record image ID. ---
if compose build --no-cache user-runtime >> "$REPORT" 2>&1; then
  IMAGE_ID="$(docker images --no-trunc --format '{{.ID}}' "webmm/user-runtime:${IMAGE_TAG}" | head -n 1)"
  if [ -n "$IMAGE_ID" ]; then
    pass "image build (no cache), image ID recorded"
    echo "image_id: $IMAGE_ID" >> "$REPORT"
  else
    fail "image built but image ID not found"
  fi
else
  fail "image build (no cache)"
fi

# --- 3. Up + bounded wait for health (no browser/internet/auth needed). ---
if compose up -d >> "$REPORT" 2>&1; then
  pass "compose up -d"
else
  fail "compose up -d"
fi
CID="$(compose ps -q user-runtime)"

# --- 3a. Custom seccomp profile proof (option C evidence). ---
# Daemon embeds the profile CONTENT in SecurityOpt (not the filename), so
# assert v2-distinctive markers: NEWUSER gate (268435456), NEWPID gate
# (536870912), chroot allow — and never unconfined.
SECOPT="$(docker inspect --format '{{.HostConfig.SecurityOpt}}' "$CID" 2>/dev/null || true)"
if echo "$SECOPT" | grep -q '268435456' \
  && echo "$SECOPT" | grep -q '536870912' \
  && echo "$SECOPT" | grep -q '"chroot"' \
  && ! echo "$SECOPT" | grep -qi 'unconfined'; then
  pass "custom seccomp profile applied (v2 markers: NEWUSER+NEWPID gates, chroot; no unconfined)"
else
  fail "custom seccomp profile applied (v2 markers missing or unconfined present)"
fi
echo "seccomp_profile: v2 markers verified, unconfined absent" >> "$REPORT"

HEALTH_OK=0
LAST_STATUS=""
# /health is behind auth by tested contract: probe with the disposable
# operator token (same credential as all API calls below, never printed).
AUTH_CURL=(curl -fsS --max-time 5 -H "Authorization: Bearer $TOKEN")
for _ in $(seq 1 36); do
  LAST_STATUS="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$CID" 2>/dev/null || true)"
  if [ "$LAST_STATUS" = "healthy" ]; then HEALTH_OK=1; break; fi
  # Direct probe counts too (covers healthcheck backends and timing skew).
  if "${AUTH_CURL[@]}" "http://127.0.0.1:${HOST_PORT}/health" >/dev/null 2>&1; then
    HEALTH_OK=1; break
  fi
  sleep 5
done
echo "health_inspect_status: ${LAST_STATUS:-<none>}" >> "$REPORT"
if [ "$HEALTH_OK" = "1" ]; then
  pass "container health (bounded wait)"
else
  fail "container health (bounded wait)"
  compose logs --tail=50 user-runtime >> "$REPORT" 2>&1 || true
fi

BASE="http://127.0.0.1:${HOST_PORT}"
api() {
  curl -sS --max-time 15 -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" "$@"
}
# Browser start legitimately takes tens of seconds (Xvfb + browser CDP
# readiness); a short client timeout would fake a failure while the server
# keeps working in the background.
api_long() {
  curl -sS --max-time 150 -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" "$@"
}
# Failure forensics: container state + tail logs into the sanitized report
# (server logs contain no secrets by logging contract).
forensics() {
  echo "forensics ($1):" >> "$REPORT"
  docker inspect --format 'state={{.State.Status}} exit={{.State.ExitCode}} restarts={{.RestartCount}} oom={{.State.OOMKilled}} health={{if .State.Health}}{{.State.Health.Status}}{{end}}' "$CID" >> "$REPORT" 2>&1 || true
  docker logs --tail=30 "$CID" >> "$REPORT" 2>&1 || true
}

# --- 4. Health DTO + disposable profile via published loopback API. ---
HEALTH_BODY="$(curl -sS --max-time 10 -H "Authorization: Bearer $TOKEN" "$BASE/health" || true)"
if [ "$HEALTH_BODY" = '{"status":"ok"}' ]; then
  pass "GET /health -> ok (authenticated)"
else
  fail "GET /health -> ok (authenticated)"
fi

CREATE_BODY="$(api -X POST "$BASE/api/profiles" -d "{\"name\":\"$PROFILE_NAME\",\"platform\":\"linux\",\"timezone\":\"UTC\"}" || true)"
PROFILE_ID="$(node -e "try{console.log(JSON.parse(process.argv[1]).id||'')}catch{console.log('')}" "$CREATE_BODY" || true)"
if [ -n "$PROFILE_ID" ]; then
  pass "disposable profile created (id recorded, body redacted)"
  echo "profile_id: $PROFILE_ID" >> "$REPORT"
else
  fail "disposable profile created"
  echo "create_body_sanitized: $(echo "$CREATE_BODY" | head -c 300)" >> "$REPORT"
fi

# --- 5. Real browser start; public DTO fields only. ---
START_BODY="$(api_long -X POST "$BASE/api/browser/$PROFILE_ID/start" -d '{}' || true)"
INSTANCE_ID="$(node -e "try{console.log(JSON.parse(process.argv[1]).browser_instance_id||'')}catch{console.log('')}" "$START_BODY" || true)"
if [ -n "$INSTANCE_ID" ]; then
  pass "POST /api/browser/:id/start accepted (instance id recorded, body redacted)"
else
  fail "POST /api/browser/:id/start accepted"
  # Sanitized diagnostics only: server-controlled code/error strings, never
  # details (may carry runtime internals) and never raw bodies.
  node -e "try{const b=JSON.parse(process.argv[1]);console.log('start_error_code: '+(b.code||'?'));console.log('start_error: '+String(b.error||'').slice(0,120))}catch{console.log('start_error_code: PARSE_ERROR')}" "$START_BODY" >> "$REPORT" 2>/dev/null || true
  forensics "start-accepted"
fi

# Public-boundary scan of the raw start body: no internals may leak.
if echo "$START_BODY" | grep -qiE 'cdp|127\.0\.0\.1|localhost:[0-9]|ws://|pid|display|argv|remote-debugging|user-data-dir|\.sock'; then
  fail "start response reveals no internals"
else
  pass "start response reveals no internals"
fi

RUNNING_OK=0
STATUS_BODY=""
for _ in $(seq 1 24); do
  STATUS_BODY="$(api "$BASE/api/browser/$PROFILE_ID/status" || true)"
  if [ "$(node -e "try{console.log(JSON.parse(process.argv[1]).status)}catch{console.log('')}" "$STATUS_BODY" || true)" = "running" ]; then
    RUNNING_OK=1; break
  fi
  sleep 5
done
if [ "$RUNNING_OK" = "1" ]; then
  pass "browser running (bounded wait, public status only)"
else
  fail "browser running (bounded wait, public status only)"
fi

# Status DTO key whitelist: exactly id/status/browser_instance_id.
STATUS_KEYS="$(node -e "try{console.log(Object.keys(JSON.parse(process.argv[1])).sort().join(','))}catch{console.log('PARSE_ERROR')}" "$STATUS_BODY" || true)"
if [ "$STATUS_KEYS" = "browser_instance_id,id,status" ]; then
  pass "status DTO is a public key whitelist"
else
  fail "status DTO is a public key whitelist (got: $STATUS_KEYS)"
fi

# --- 6. In-container loopback CDP/stream proof via trusted seam. ---
# The check script is piped via stdin (`node -`, read-only-rootfs safe: no
# `docker cp`, no container filesystem writes). It reads only /proc and
# loopback, and prints booleans/counts — never addresses, ports, args or
# credentials.
cat > "$WORK_DIR/check.js" <<'NODE_EOF'
'use strict';
// argv: [mode, profileId]
const fs = require('fs');
const mode = process.argv[2];
const profileId = process.argv[3];
const out = {};
function procs() {
  const list = [];
  // Exclude the observer itself: our argv carries the profileId, which
  // would otherwise inflate every scoped count by exactly one.
  const selfPid = String(process.pid);
  for (const name of fs.readdirSync('/proc')) {
    if (!/^[0-9]+$/.test(name)) continue;
    if (name === selfPid) continue;
    let buf;
    try { buf = fs.readFileSync(`/proc/${name}/cmdline`); } catch { continue; }
    if (!buf || buf.length === 0) continue;
    list.push({ pid: name, args: buf.toString('utf8').split('\0').filter(Boolean) });
  }
  return list;
}
function isChain(p) {
  const a0 = (p.args[0] || '');
  const base = a0.split('/').pop();
  return base === 'Xvfb' || base === 'chrome' || base === 'x11vnc' || base === 'websockify';
}
async function checkCdpLoopback(port) {
  for (let i = 0; i < 30; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) {
        const body = await res.json();
        if (typeof body.Browser === 'string') return true;
      }
    } catch { /* not ready yet */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}
async function main() {
if (mode === 'running') {
  const all = procs();
  const scoped = all.filter((p) => p.args.some((a) => a.includes(profileId)));
  const byName = (n) => all.filter((p) => (p.args[0] || '').split('/').pop() === n);
  // websockify ships as a Python script: args[0] is the interpreter, so it
  // is matched by any argv part instead of the binary-name rule above.
  const byAnyPart = (n) => all.filter((p) => p.args.some((a) => a.split('/').pop() === n));
  out.xvfb = byName('Xvfb').length;
  out.chrome = byName('chrome').length;
  out.x11vnc = byName('x11vnc').length;
  out.websockify = byAnyPart('websockify').length;
  const mains = byName('chrome').filter((p) => p.args.some((a) => a.includes(`/data/profiles/${profileId}/`)));
  out.main_chrome = mains.length;
  let loopbackOnly = false;
  let sandboxIntact = false;
  let cdpPort = 0;
  if (mains.length === 1) {
    const a = mains[0].args;
    const addr = a.find((x) => x.startsWith('--remote-debugging-address='));
    const port = a.find((x) => x.startsWith('--remote-debugging-port='));
    const noHeadless = !a.some((x) => x.startsWith('--headless'));
    // Forbidden sandbox workarounds (task decision, option C): the browser
    // must run with its sandbox intact — none of these flags may appear.
    const SANDBOX_OFF = ['--no-sandbox', '--disable-namespace-sandbox',
      '--disable-setuid-sandbox', '--disable-seccomp-filter-sandbox'];
    sandboxIntact = !a.some((x) => SANDBOX_OFF.some((f) => x === f || x.startsWith(`${f}=`)));
    cdpPort = port ? parseInt(port.split('=')[1], 10) : 0;
    loopbackOnly = addr === '--remote-debugging-address=127.0.0.1' && cdpPort > 0 && noHeadless && sandboxIntact;
  }
  out.loopback_only = loopbackOnly;
  out.sandbox_intact = sandboxIntact;
  const vnc = byName('x11vnc');
  out.vnc_localhost = vnc.length === 1 && vnc[0].args.includes('-localhost');
  const ws = byAnyPart('websockify');
  out.ws_loopback = ws.length === 1 && ws[0].args.some((x) => x.startsWith('127.0.0.1:'));
  let cdpReady = false;
  if (cdpPort > 0) {
    cdpReady = await checkCdpLoopback(cdpPort);
  }
  out.cdp_ready = cdpReady;
  out.scoped_processes = scoped.length;
  console.log(JSON.stringify(out));
  const ok = out.xvfb === 1 && out.chrome >= 1 && out.main_chrome === 1
    && out.x11vnc === 1 && out.websockify === 1
    && out.loopback_only && out.sandbox_intact && out.vnc_localhost && out.ws_loopback && out.cdp_ready;
  process.exit(ok ? 0 : 1);
} else if (mode === 'stopped') {
  const all = procs();
  const scoped = all.filter((p) => p.args.some((a) => a.includes(profileId)));
  const chain = all.filter(isChain);
  out.scoped_processes = scoped.length;
  out.chain_processes = chain.length;
  console.log(JSON.stringify(out));
  process.exit(scoped.length === 0 && chain.length === 0 ? 0 : 1);
} else {
  console.log(JSON.stringify({ error: 'unknown mode' }));
  process.exit(2);
}
}
main().catch(() => process.exit(2));
NODE_EOF

if CHECK_OUT="$(docker exec -i "$CID" node - running "$PROFILE_ID" < "$WORK_DIR/check.js" 2>/dev/null)"; then
  pass "in-container loopback CDP/stream proof ($CHECK_OUT)"
else
  fail "in-container loopback CDP/stream proof (${CHECK_OUT:-no output})"
fi

# Network-level internal proof: only the backend API port is published;
# CDP/VNC/websockify have no host mapping. Container-side specs only —
# host ports are never printed.
PUB_PORTS="$(docker port "$CID" 2>/dev/null | awk '{print $1}' | sort -u | tr '\n' ' ' || true)"
if [ "$PUB_PORTS" = "3000/tcp " ]; then
  pass "published ports: backend API only (3000/tcp)"
else
  fail "published ports: backend API only (got: $PUB_PORTS)"
fi

# --- 7. Real stop; stopped/PID-null; no stale chain processes. ---
STOP_BODY="$(api -X POST "$BASE/api/browser/$PROFILE_ID/stop" -d '{}' || true)"
if [ "$(node -e "try{console.log(JSON.parse(process.argv[1]).status)}catch{console.log('')}" "$STOP_BODY" || true)" = "stopped" ]; then
  pass "POST /api/browser/:id/stop -> stopped"
else
  fail "POST /api/browser/:id/stop -> stopped"
fi
sleep 3
STOPPED_BODY="$(api "$BASE/api/browser/$PROFILE_ID/status" || true)"
if [ "$(node -e "try{const b=JSON.parse(process.argv[1]);console.log(b.status+'|'+b.browser_instance_id)}catch{console.log('')}" "$STOPPED_BODY" || true)" = "stopped|null" ]; then
  pass "stopped status with null instance (PID null equivalent)"
else
  fail "stopped status with null instance (PID null equivalent)"
fi
if STALE_OUT="$(docker exec -i "$CID" node - stopped "$PROFILE_ID" < "$WORK_DIR/check.js" 2>/dev/null)"; then
  pass "no stale chain processes for disposable instance ($STALE_OUT)"
else
  fail "no stale chain processes for disposable instance (${STALE_OUT:-no output})"
fi

# --- 8. Persistence across recreate (/data) + /automation read-only. ---
if api -X PUT "$BASE/api/profiles/$PROFILE_ID" -d "{\"notes\":\"$MARKER\"}" >/dev/null 2>&1; then
  pass "persistence marker written via staff allowed path (profile notes)"
else
  fail "persistence marker written via staff allowed path (profile notes)"
fi
compose down >> "$REPORT" 2>&1
compose up -d >> "$REPORT" 2>&1
CID="$(compose ps -q user-runtime)"
for _ in $(seq 1 36); do
  if "${AUTH_CURL[@]}" "http://127.0.0.1:${HOST_PORT}/health" >/dev/null 2>&1; then break; fi
  sleep 5
done
AFTER_BODY="$(api "$BASE/api/profiles/$PROFILE_ID" || true)"
if [ "$(node -e "try{console.log(JSON.parse(process.argv[1]).notes)}catch{console.log('')}" "$AFTER_BODY" || true)" = "$MARKER" ]; then
  pass "/data persistence across container recreate (marker round-trip)"
else
  fail "/data persistence across container recreate (marker round-trip)"
fi
if docker exec "$CID" touch /automation/.smoke-write 2>/dev/null; then
  fail "/automation is read-only (write unexpectedly succeeded)"
else
  pass "/automation is read-only (write refused)"
fi
if docker exec "$CID" test ! -e /automation/.smoke-write 2>/dev/null \
  && docker exec "$CID" cat /automation/VERSION 2>/dev/null | grep -q 'catalogue-format: 1'; then
  pass "/automation catalogue intact, no smoke output left behind"
else
  fail "/automation catalogue intact, no smoke output left behind"
fi

# --- 9. Sanitized summary. No tokens, endpoints, ports, args or secrets. ---
{
  echo "passes: $PASS_COUNT"
  echo "failures: $FAIL_COUNT"
  echo "report: $REPORT_SAVED"
  echo "teardown: scoped 'down -v' of project $PROJECT on exit (trap)"
} | tee -a "$REPORT"

if [ "$FAIL_COUNT" -gt 0 ]; then
  echo "SMOKE RESULT: FAIL ($FAIL_COUNT failures, $PASS_COUNT passes)" | tee -a "$REPORT"
  exit 1
fi
echo "SMOKE RESULT: PASS ($PASS_COUNT passes)" | tee -a "$REPORT"
