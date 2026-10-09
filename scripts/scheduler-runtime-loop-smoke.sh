#!/usr/bin/env bash
# Runtime v1 dispatch loop smoke (WMM-20261009-03 §8/§9.1).
#
# Proves the wiring that was dead before this task: the runtime tick
# autonomously drives an occurrence to terminal (offer -> arbiter grant ->
# poll -> submit -> release) with heartbeat cadence, no manual touches.
#
# Runs the node scenario (real CP router + real arbiter + real runtime
# scheduler over HTTP; no Docker needed — tier that always runs).
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPORT_DIR="$REPO/.smoke-reports"; mkdir -p "$REPORT_DIR"
REPORT="$REPORT_DIR/scheduler-runtime-loop-$(date -u +%Y%m%d-%H%M%S)-$$.log"

cd "$REPO"
{
  echo "runtime v1 dispatch loop smoke @ $(date -u +%FT%TZ)"
  echo "repo: $REPO"
  echo "sha=$(git rev-parse HEAD 2>/dev/null || echo nogit)"
} >> "$REPORT"

if timeout 150 node scripts/scheduler-runtime-loop-smoke-scenario.js >> "$REPORT" 2>&1; then
  printf 'SMOKE RESULT: PASS (%s)\n' "$REPORT" | tee -a "$REPORT"
  exit 0
fi

printf 'SMOKE RESULT: FAIL (%s)\n' "$REPORT" | tee -a "$REPORT"
exit 1
