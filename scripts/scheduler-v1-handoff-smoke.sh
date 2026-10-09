#!/usr/bin/env bash
# Runtime v1 -> v1-executor handoff live smoke (WMM-20261009-04 §8/§9.1).
#
# Proves the first autonomous scheduled run: the runtime tick drives an
# occurrence to `completed` via the local AutomationV1Executor (server-side
# snapshot from the catalogue, run_id backfill, legacy tables empty), with
# the REAL control-plane arbiter over HTTP and no Docker dependency.
#
# Runs the node scenario (real CP router + real arbiter + real runtime
# scheduler + real executor; no Docker needed — tier that always runs).
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPORT_DIR="$REPO/.smoke-reports"; mkdir -p "$REPORT_DIR"
REPORT="$REPORT_DIR/scheduler-v1-handoff-$(date -u +%Y%m%d-%H%M%S)-$$.log"

cd "$REPO"
{
  echo "runtime v1 -> v1-executor handoff smoke @ $(date -u +%FT%TZ)"
  echo "repo: $REPO"
  echo "sha=$(git rev-parse HEAD 2>/dev/null || echo nogit)"
} >> "$REPORT"

if timeout 150 node scripts/scheduler-v1-handoff-smoke-scenario.js >> "$REPORT" 2>&1; then
  printf 'SMOKE RESULT: PASS (%s)\n' "$REPORT" | tee -a "$REPORT"
  exit 0
fi

printf 'SMOKE RESULT: FAIL (%s)\n' "$REPORT" | tee -a "$REPORT"
exit 1
