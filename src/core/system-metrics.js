'use strict';

/**
 * Shared process/disk metric collection (WMM-20261216-01, TS §23.3).
 *
 * Used by both the runtime stats adapter (src/api/system-stats.js) and the
 * control-plane system-status route. Numbers only — no paths, no env, no
 * error strings leave these functions (TS §21.1 health minimalism).
 *
 * - process: os.loadavg/free/total + process.cpuUsage/memoryUsage. This is
 *   PROCESS-level; container-level CPU/mem is explicitly out of scope for
 *   the MVP (no stats API in the provisioner — TASK.md §2).
 * - disk: fs.statfs per directory (total/free bytes). statfs is unavailable
 *   on some platforms → both values null, never a thrown error.
 */

const os = require('os');
const fs = require('fs');

function collectProcessSnapshot() {
  try {
    const cpu = process.cpuUsage();
    const mem = process.memoryUsage();
    return {
      load_avg_1m: Number((os.loadavg()[0] || 0).toFixed(2)),
      free_mem_bytes: Number(os.freemem()) || 0,
      total_mem_bytes: Number(os.totalmem()) || 0,
      rss_bytes: Number(mem.rss) || 0,
      cpu_user_ms: Math.round((cpu.user || 0) / 1000),
      cpu_system_ms: Math.round((cpu.system || 0) / 1000),
    };
  } catch {
    return null;
  }
}

function statfsOrNull(dir) {
  try {
    const stat = fs.statfsSync(dir);
    const total = Number(stat.blocks) * Number(stat.bsize);
    const free = Number(stat.bavail) * Number(stat.bsize);
    if (!Number.isFinite(total) || !Number.isFinite(free)) return null;
    return { total_bytes: total, free_bytes: free };
  } catch {
    return null;
  }
}

/**
 * @param {Record<string, string>} dirs - label -> absolute directory
 * @returns {Record<string, {total_bytes: number, free_bytes: number}|null>}
 */
function collectDiskSnapshots(dirs) {
  const out = {};
  for (const [label, dir] of Object.entries(dirs || {})) {
    out[label] = typeof dir === 'string' && dir.length > 0 ? statfsOrNull(dir) : null;
  }
  return out;
}

module.exports = { collectProcessSnapshot, collectDiskSnapshots, statfsOrNull };
