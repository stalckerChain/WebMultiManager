'use strict';

/**
 * Runtime system stats adapter (WMM-20261216-01, TS §23.3 Metrics MVP).
 *
 * Bearer-authenticated via the global runtime authMiddleware (core/app.js);
 * exactly one literal read-only operation:
 *   GET /api/internal/system/stats
 *
 * The response is a numbers-only snapshot (allowlist of state enums and
 * non-negative integers / nulls) — no paths, env, credentials or error
 * strings (TS §21.1/§23.2). Every block is collected independently with
 * its own try/catch: one broken source yields `null` for that block, never
 * a 500 (a diagnostics endpoint must survive partial failures).
 *
 * Semantics documented in docs/API.md: terminal browser_instances rows are
 * pruned, so failed counts and start-duration aggregates describe the
 * current snapshot / recent rows, not cumulative history.
 */

const path = require('path');
const express = require('express');
const { getDatabase } = require('../db');
const { createMetricsQueries } = require('../db/metrics-queries');
const { getDataDir } = require('../core/data-dir');
const { collectProcessSnapshot, collectDiskSnapshots } = require('../core/system-metrics');
const { activeStreamBridgeCount } = require('./stream-bridge');

const router = express.Router();

function block(fn, fallback = null) {
  try {
    const value = fn();
    return value === undefined ? fallback : value;
  } catch {
    return fallback;
  }
}

/**
 * Build the FR1 snapshot (exact key set from TASK.md FR1). All blocks are
 * independent: a failing source yields null for its block only.
 * @param {{database?: object, nowMs?: number}} [options]
 */
function buildSystemStats({ database, nowMs = Date.now() } = {}) {
  let db = database;
  if (!db) {
    try { db = getDatabase(); } catch { db = null; }
  }
  const metrics = db ? block(() => createMetricsQueries(db)) : null;
  const dataDir = block(() => getDataDir());

  const startDur = metrics ? block(() => metrics.browserStartDuration()) : null;
  const taskDur = metrics ? block(() => metrics.taskDuration()) : null;
  const disk = block(() => collectDiskSnapshots({
    data: dataDir,
    logs: dataDir ? path.join(dataDir, 'logs') : null,
  }));
  const dataDisk = (disk && disk.data) || null;
  const logsDisk = (disk && disk.logs) || null;

  return {
    collected_at: new Date(nowMs).toISOString(),
    browser_instances: metrics ? block(() => metrics.countBrowserInstancesByState()) : null,
    leases: metrics ? block(() => metrics.countLeasesByOwnerAndState()) : null,
    tasks: metrics ? block(() => metrics.countTasksByStatus()) : null,
    runs: metrics ? block(() => metrics.countRunsByStatus()) : null,
    scheduler: metrics ? block(() => metrics.schedulerStats(nowMs)) : null,
    durations: {
      browser_start_avg_ms: startDur ? startDur.avg_ms : null,
      browser_start_max_ms: startDur ? startDur.max_ms : null,
      browser_start_samples: startDur ? startDur.samples : 0,
      task_avg_ms: taskDur ? taskDur.avg_ms : null,
      task_max_ms: taskDur ? taskDur.max_ms : null,
      task_samples: taskDur ? taskDur.samples : 0,
    },
    process: block(() => collectProcessSnapshot()),
    disk: {
      data_total_bytes: dataDisk ? dataDisk.total_bytes : null,
      data_free_bytes: dataDisk ? dataDisk.free_bytes : null,
      logs_total_bytes: logsDisk ? logsDisk.total_bytes : null,
      logs_free_bytes: logsDisk ? logsDisk.free_bytes : null,
    },
    streams: block(() => ({ bridge_active: activeStreamBridgeCount() })),
  };
}

router.get('/stats', (req, res) => {
  res.json(buildSystemStats({}));
});

module.exports = { router, buildSystemStats };
