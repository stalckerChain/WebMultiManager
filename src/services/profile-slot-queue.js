/**
 * Profile slot queue (WMM-20261010-04 slice 2).
 *
 * Live extraction of the executor queue-core from the deleted
 * src/executor/index.js (WMM-20261010-01 freeze, slice 2 drop). The queue
 * backs the live account-setup reservation flow (POST
 * /api/internal/profiles/:id/setup-reservation) and the best-effort queue
 * cleanup on profile delete (DELETE /api/profiles/:id).
 *
 * Move + rename: queue structures, processQueue (incl. random choice and
 * runActiveCounts), acquireProfileSlot (pending/cancel/release semantics),
 * removeQueuedGroupsForProfile, notifyQueueConfigChanged,
 * resetGlobalQueueForTests and getGlobalParallelLimit are line-for-line the
 * same as the executor module, minus the RunExecutor/spawn/stAuto0 wiring
 * (removed per TASK §4.1). A single profile may belong to only one
 * executing process at a time.
 */

// Global Profile Queue — single profile may belong to only one executing process at a time
const globalQueue = [];
const activeProfiles = new Set();
const activeProfileToRun = new Map();
const runActiveCounts = new Map();
const activeItems = new Map();

function getGlobalParallelLimit() {
  try {
    const { getDatabase } = require('../db');
    const db = getDatabase();
    const row = db.prepare("SELECT value FROM system_config WHERE key='global_parallel_limit'").get();
    if (row) {
      const n = parseInt(row.value, 10);
      if (Number.isInteger(n) && n >= 1 && n <= 20) return n;
    }
  } catch (_e) { /* ignore */ }
  // fallback to legacy parallel_limit if global not set
  try {
    const { getDatabase } = require('../db');
    const db = getDatabase();
    const row = db.prepare("SELECT value FROM system_config WHERE key='parallel_limit'").get();
    if (row) {
      const n = parseInt(row.value, 10);
      if (Number.isInteger(n) && n >= 1 && n <= 20) return n;
    }
  } catch (_e) { /* ignore */ }
  return 2;
}

function processQueue() {
  while (true) {
    const globalLimit = getGlobalParallelLimit();
    if (activeProfiles.size >= globalLimit) break;
    const candidates = [];
    for (let i = 0; i < globalQueue.length; i++) {
      const item = globalQueue[i];
      if (item.cancelled) continue;
      const runActive = runActiveCounts.get(item.runId) || 0;
      const runLimit = item.executor ? item.executor.run.parallel_limit || 2 : Infinity;
      if (activeProfiles.has(item.profileId)) continue;
      if (runActive >= runLimit) continue;
      candidates.push(i);
    }
    if (candidates.length === 0) break;
    const chosenIdx = candidates[Math.floor(Math.random() * candidates.length)];
    const item = globalQueue.splice(chosenIdx, 1)[0];
    if (item.cancelled) continue;
    activeProfiles.add(item.profileId);
    activeProfileToRun.set(item.profileId, item.runId);
    activeItems.set(item.profileId, item);
    runActiveCounts.set(item.runId, (runActiveCounts.get(item.runId) || 0) + 1);
    // Start async execution
    (async () => {
      try {
        if (item.execute) await item.execute();
        else {
          item.resolve();
        }
      } catch (err) {
        try {
          if (!item.executor) throw err;
          const live = await item.executor.options.getRunTasks();
          for (const task of item.tasks) {
            const current = live.find(t => t.id === task.id);
            const stillActive = !current || current.status === 'running' || current.status === 'pending' || current.status === 'queued';
            if (stillActive) {
              item.executor.options.updateRunTaskStatus(
                task.id,
                'failed',
                null,
                (current && current.log_file_path) || null,
                null,
                current && current.error_message ? null : `Profile execution failed: ${err.message}`
              );
            }
          }
        } catch (_e) { /* ignore */ }
        if (item.executor?.options?.logger) {
          item.executor.options.logger.error({ err: err.message, profileId: item.profileId }, 'Profile execution failed');
        }
        item.reject(err);
      } finally {
        activeProfiles.delete(item.profileId);
        activeProfileToRun.delete(item.profileId);
        activeItems.delete(item.profileId);
        const cur = runActiveCounts.get(item.runId) || 1;
        if (cur <= 1) runActiveCounts.delete(item.runId);
        else runActiveCounts.set(item.runId, cur - 1);
        processQueue();
      }
    })();
  }
}

function notifyQueueConfigChanged() {
  processQueue();
}

function acquireProfileSlot(profileId, ownerId) {
  let item;
  let settled = false;
  const promise = new Promise((resolve, reject) => {
    let releaseHold;
    item = {
      runId: `account-setup:${ownerId}`,
      profileId,
      tasks: [],
      cancelled: false,
      resolve,
      reject,
      execute: () => new Promise(release => {
        releaseHold = release;
        settled = true;
        resolve({ release: () => releaseHold && releaseHold() });
      }),
    };
    globalQueue.push(item);
    processQueue();
  });
  promise.cancel = () => {
    if (settled || !item) return false;
    const index = globalQueue.indexOf(item);
    if (index < 0) return false;
    globalQueue.splice(index, 1);
    item.cancelled = true;
    item.reject(new Error('setup reservation cancelled'));
    return true;
  };
  return promise;
}

function removeQueuedGroupsForProfile(profileId) {
  let removed = 0;
  for (let i = globalQueue.length - 1; i >= 0; i--) {
    if (globalQueue[i].profileId === profileId) {
      const item = globalQueue.splice(i, 1)[0];
      item.cancelled = true;
      try { item.reject(new Error('profile deleted')); } catch (_e) { /* ignore */ }
      removed++;
      try { require('../logger').logger.info({ profileId, runId: item.runId }, 'Removed queued profile group after profile deletion'); } catch (_e) { /* ignore */ }
    }
  }
  if (removed > 0) processQueue();
  return removed;
}

function resetGlobalQueueForTests() {
  globalQueue.length = 0;
  activeProfiles.clear();
  activeProfileToRun.clear();
  activeItems.clear();
  runActiveCounts.clear();
}

module.exports = {
  processQueue,
  notifyQueueConfigChanged,
  acquireProfileSlot,
  removeQueuedGroupsForProfile,
  resetGlobalQueueForTests,
  getGlobalParallelLimit,
};
