#!/usr/bin/env bash
# Host-arbiter scheduler smoke (WMM-20261007-01 §8).
#
# Tier 1 (always): scheduler unit suites must pass.
# Tier 2 (always): file-backed live scenario (4 users, N=2, round-robin,
#   manual 409, heartbeat/reclaim, load-gate, restart) must pass.
# Tier 3 (Linux Docker host only): regression automation-v1 smoke. Without a
#   Docker daemon this tier is BLOCKED (exit 3) — environment, not product
#   evidence — tiers 1-2 still gate acceptance.
set -euo pipefail

BLOCKED=3
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPORT_DIR="$REPO/.smoke-reports"; mkdir -p "$REPORT_DIR"
REPORT="$REPORT_DIR/scheduler-arbiter-$(date -u +%Y%m%d-%H%M%S)-$$.log"
PASS=0; FAIL=0
pass() { PASS=$((PASS + 1)); printf 'PASS: %s\n' "$1" | tee -a "$REPORT"; }
fail() { FAIL=$((FAIL + 1)); printf 'FAIL: %s\n' "$1" | tee -a "$REPORT"; }

cd "$REPO"
{
  echo "scheduler-arbiter smoke @ $(date -u +%FT%TZ)"
  echo "repo: $REPO"
} >> "$REPORT"

if npx vitest run tests/unit/scheduler-arbiter.test.js tests/unit/scheduler-v1.test.js tests/unit/control-plane-scheduler-schema.test.js tests/unit/scheduler-manual-gate.test.js tests/unit/scheduler-runtime-api.test.js >> "$REPORT" 2>&1; then
  pass "scheduler unit suites (arbiter/v1/schema/manual-gate/runtime-api)"
else
  fail "scheduler unit suites"
fi

if node scripts/scheduler-arbiter-smoke-scenario.js >> "$REPORT" 2>&1; then
  pass "arbiter live scenario 16/16 (offers/grants/round-robin/409/heartbeat/reclaim/load-gate/restart)"
else
  fail "arbiter live scenario"
fi

# WMM-20261009-03: runtime-side v1 loop end-to-end (real CP router + real
# arbiter + real runtime scheduler over HTTP): occurrence -> terminal
# without manual offer, grant released, heartbeat cadence, stop idempotent.
if timeout 150 node scripts/scheduler-runtime-loop-smoke-scenario.js >> "$REPORT" 2>&1; then
  pass "runtime v1 dispatch loop (offer/grant/submit/release + heartbeat, autonomous)"
else
  fail "runtime v1 dispatch loop"
fi

if [ "$FAIL" != 0 ]; then
  printf 'SMOKE RESULT: FAIL (%s passes, %s failures)\n' "$PASS" "$FAIL" | tee -a "$REPORT"
  exit 1
fi

# Tier 3: full Docker regression (needs daemon + images + time).
if [ "$(uname -s)" != Linux ] || ! command -v docker >/dev/null 2>&1 || ! timeout 15 docker info >/dev/null 2>&1; then
  printf 'SMOKE RESULT: BLOCKED (tiers 1-2 PASS %s/%s; no Docker daemon for tier-3 regression)\n' "$PASS" "$FAIL" | tee -a "$REPORT"
  echo "BLOCKED: Linux Docker host required for tier-3 regression (automation-v1 smoke)" >&2
  exit "$BLOCKED"
fi

if bash scripts/automation-v1-docker-smoke.sh >> "$REPORT" 2>&1; then
  pass "regression automation-v1 docker smoke"
else
  fail "regression automation-v1 docker smoke"
fi

if [ "$FAIL" = 0 ]; then
  printf 'SMOKE RESULT: PASS (%s passes, %s failures)\n' "$PASS" "$FAIL" | tee -a "$REPORT"
else
  printf 'SMOKE RESULT: FAIL (%s passes, %s failures)\n' "$PASS" "$FAIL" | tee -a "$REPORT"
  exit 1
fi
