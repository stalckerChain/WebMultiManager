'use strict';

/**
 * Control-plane boot reconcile (WMM-20260921-01 §4.3 item 5).
 *
 * Compares the registry only with exact matching labelled Docker resources
 * (via provisioner `reconcileRuntimes`) and records truthful state.
 * - Never resurrects a deleted user, never duplicates a running runtime.
 * - Orphans (Docker-side runtime without a registry row, or registry row
 *   without a Docker runtime) are reported as bounded safe diagnostics.
 * - Automatic deletion requires an exact registry/label ownership match and
 *   is NOT performed here — removal stays an explicit trusted cleanup call.
 */

const { isValidUserId } = require('./user-ids');

function getLogger() {
  try { return require('../logger').logger; } catch { return console; }
}

async function reconcileOnBoot({ database, provisionerCall, listEntries, setState }) {
  const logger = getLogger();
  const registry = new Map();
  for (const row of listEntries(database)) {
    registry.set(row.user_id, row);
  }
  let dockerRuntimes = [];
  let provisionerAvailable = true;
  try {
    const result = await provisionerCall('reconcileRuntimes', {});
    dockerRuntimes = Array.isArray(result.runtimes) ? result.runtimes : [];
  } catch (err) {
    provisionerAvailable = false;
    logger.warn({ component: 'control-plane', code: err.code || 'PROVISIONER_UNAVAILABLE' }, 'Boot reconcile: provisioner unavailable, registry unchanged');
    return { provisionerAvailable, updated: 0, orphans: [] };
  }
  const dockerByUser = new Map();
  for (const r of dockerRuntimes) {
    if (r && isValidUserId(r.userId)) dockerByUser.set(r.userId, r);
  }
  let updated = 0;
  const orphans = [];
  for (const [userId, row] of registry) {
    const found = dockerByUser.get(userId);
    if (!found) {
      if (row.state === 'running' || row.state === 'starting') {
        setState(database, userId, 'absent', { errorCode: 'RECONCILE_NOT_FOUND' });
        updated += 1;
      }
    } else {
      const state = ['running', 'starting', 'stopping', 'failed'].includes(found.state) ? found.state : 'failed';
      if (row.state !== state) {
        setState(database, userId, state);
        updated += 1;
      }
      dockerByUser.delete(userId);
    }
  }
  // Remaining docker-side entries have no registry row → orphan diagnostics.
  for (const [userId, r] of dockerByUser) {
    orphans.push({ userId, runtimeId: r.runtimeId, state: r.state || 'unknown' });
  }
  if (orphans.length > 0) {
    logger.warn({ component: 'control-plane', orphans: orphans.length }, 'Boot reconcile: orphan runtimes reported (no automatic deletion)');
  }
  logger.info({ component: 'control-plane', updated, orphans: orphans.length }, 'Boot reconcile completed');
  return { provisionerAvailable, updated, orphans };
}

module.exports = { reconcileOnBoot };
