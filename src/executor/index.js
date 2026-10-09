/**
 * @deprecated legacy freeze — unreachable in prod, removal in slice 2
 * (WMM-20261010-01). RunExecutor and the global profile queue back the
 * frozen stAuto0 automation path. Under the default freeze no router or
 * scheduler reaches this code; it stays for tests and opt-in rollback.
 * Any entry (launchRun/resetStaleTasks/processQueue) in default prod is a
 * bypass and is logged with frozen:true.
 */

const path = require('path');
const fs = require('fs');
const { getBrowserDataDir } = require('../core/profile-path');
const { appendRunStage, resolveRunLogPath, cleanupRunLogs } = require('../logger');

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
          await item.executor._executeProfile(item.profileId, item.tasks);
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
        if (item.executor?._checkRunCompletion) item.executor._checkRunCompletion();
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

function removeQueuedGroupsForRun(runId) {
  let removed = 0;
  for (let i = globalQueue.length - 1; i >= 0; i--) {
    if (globalQueue[i].runId === runId) {
      const item = globalQueue.splice(i, 1)[0];
      item.cancelled = true;
      // queued tasks were maybe in 'queued' status — they will be handled by cancel flow (marked failed)
      // Resolve reject to not hang start()
      try { item.reject(new Error('cancelled')); } catch (_e) { /* ignore */ }
      removed++;
    }
  }
  return removed;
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

function resetStaleTasks(db) {
  // WMM-20261010-01 slice 1: legacy run_tasks have no writer under the
  // default freeze — a call here is a bypass, logged with frozen:true.
  try { require('../logger').logger.warn({ frozen: true }, 'legacy resetStaleTasks called despite freeze'); } catch { /* ignore */ }
  try {
    db.prepare("UPDATE run_tasks SET status = 'pending' WHERE status = 'queued'").run();
  } catch (_e) { /* ignore */ }
  try {
    db.prepare("UPDATE run_tasks SET status = 'failed', error_message = COALESCE(error_message, 'interrupted by restart'), completed_at = CURRENT_TIMESTAMP WHERE status = 'running'").run();
  } catch (_e) { /* ignore */ }
  // Runs that were running but now have no pending/running tasks should be partial
  try {
    const runs = db.prepare("SELECT id FROM runs WHERE status = 'running'").all();
    for (const r of runs) {
      const tasks = db.prepare('SELECT status FROM run_tasks WHERE run_id = ?').all(r.id);
      if (tasks.length === 0) {
        db.prepare("UPDATE runs SET status = 'partial', completed_at = CURRENT_TIMESTAMP WHERE id = ?").run(r.id);
      } else if (tasks.every(t => t.status === 'success' || t.status === 'failed')) {
        const hasFailed = tasks.some(t => t.status === 'failed');
        db.prepare("UPDATE runs SET status = ?, completed_at = CURRENT_TIMESTAMP WHERE id = ?").run(hasFailed ? 'partial' : 'completed', r.id);
      }
    }
  } catch (_e) { /* ignore */ }
}

class RunExecutor {
  static instances = new Map();

  constructor(run, options) {
    this.run = { ...run };
    this.options = options;
    this.processes = new Map();
    this._cancelled = false;
    this._tasks = [];
    this._completionNotified = false;
  }

  _groupByProfile() {
    const groups = {};
    for (const task of this._tasks) {
      if (!groups[task.profile_id]) {
        groups[task.profile_id] = [];
      }
      groups[task.profile_id].push(task);
    }
    return groups;
  }

  async _checkRunCompletion() {
    if (this._cancelled) return;
    if (this._completionNotified) return;
    // Check if all queued and active for this run are done and no more pending tasks that could be queued
    const hasQueued = globalQueue.some(i => i.runId === this.run.id);
    const hasActive = (runActiveCounts.get(this.run.id) || 0) > 0;
    if (hasQueued || hasActive) return;
    // No queued/active groups, but tasks may still be pending that haven't been enqueued? In start() all groups were enqueued initially, so if no queued/active, we can finalize
    // This is called after each profile finishes
  }

  async start() {
    this._tasks = await this.options.getRunTasks();
    // If no tasks, finalize quickly
    if (!this._tasks || this._tasks.length === 0) {
      if (!this._cancelled && this.options.updateRun) {
        this.options.updateRun(this.run.id, 'partial', new Date().toISOString());
      }
      return;
    }

    const groups = this._groupByProfile();

    // TASK 1.6.0: tasks awaiting profile release get status queued
    for (const [profileId, profileTasks] of Object.entries(groups)) {
      const profile = this.options.getProfileById ? await this.options.getProfileById(profileId) : null;
      const profileName = profile ? profile.name : profileId;
      const logInfo = resolveRunLogPath(this.run.id, profileName, profileId);
      try { fs.mkdirSync(logInfo.dir, { recursive: true }); } catch (_e) { /* ignore */ }
      try { appendRunStage(logInfo.filePath, 'profile_preflight_started', { runId: this.run.id, profileId, profileName }); } catch (_e) { /* ignore */ }
      for (const task of profileTasks) {
        try {
          this.options.updateRunTaskStatus(task.id, 'queued', null, logInfo.filePath, null, null);
          task.status = 'queued';
        } catch (_e) { /* ignore */ }
      }
    }

    const promises = [];
    for (const [profileId, profileTasks] of Object.entries(groups)) {
      if (this._cancelled) break;
      const p = new Promise((resolve, reject) => {
        globalQueue.push({ runId: this.run.id, profileId, tasks: profileTasks, executor: this, resolve, reject, cancelled: false });
      });
      // Attach catch to handle spawn failure etc. already handled in processQueue, but we also need to ensure promise rejection doesn't unhandled
      const wrapped = p.catch(async (err) => {
        if (err && err.message === 'cancelled') return;
        if (err && err.message === 'profile deleted') return;
        // error already handled in processQueue's catch marking tasks, but keep logging
      });
      promises.push(wrapped);
    }

    processQueue();

    await Promise.all(promises);

    // Finalize run status if still not cancelled and updateRun exists
    if (!this._cancelled && this.options.updateRun) {
      const tasks = await this.options.getRunTasks();
      // Handle profile-deleted case: run_tasks may have been deleted via cascade, so tasks array may be smaller than original
      // If no tasks left, treat as partial (not success)
      if (!tasks || tasks.length === 0) {
        // Check if original had tasks — if so, it's partial due to deletion
        if (this._tasks.length > 0) {
          this.options.updateRun(this.run.id, 'partial', new Date().toISOString());
          if (this.options.logger) this.options.logger.info({ runId: this.run.id }, 'Run finalized as partial after profile deletion (no remaining tasks)');
        } else {
          this.options.updateRun(this.run.id, 'partial', new Date().toISOString());
        }
        return;
      }
      const statusCounts = { success: 0, failed: 0, running: 0, pending: 0, queued: 0 };
      for (const t of tasks) {
        statusCounts[t.status] = (statusCounts[t.status] || 0) + 1;
      }
      if (this.options.logger) {
        this.options.logger.info({ runId: this.run.id, ...statusCounts }, 'Run finalization: task status summary');
      }

      const allDone = tasks.every(t => t.status === 'success' || t.status === 'failed');
      if (allDone) {
        const hasFailures = tasks.some(t => t.status === 'failed');
        this.options.updateRun(this.run.id, hasFailures ? 'partial' : 'completed', new Date().toISOString());
      } else {
        // Some tasks never reported back — mark remaining as failed
        for (const task of tasks) {
          if (task.status === 'running' || task.status === 'pending' || task.status === 'queued') {
            this.options.updateRunTaskStatus(
              task.id,
              'failed',
              null,
              task.log_file_path || null,
              null,
              task.error_message ? null : 'Run finalization: task did not report back'
            );
          }
        }
        this.options.updateRun(this.run.id, 'partial', new Date().toISOString());
      }
    }
  }

  async _executeProfile(profileId, tasks) {
    const profile = this.options.getProfileById
      ? await this.options.getProfileById(profileId)
      : null;
    if (this.options.getProfileById && !profile) {
      try { require('../logger').logger.info({ profileId, runId: this.run.id }, 'Profile deleted while queued — skipping execution'); } catch (_e) { /* ignore */ }
      throw new Error('profile not found');
    }
    const profileName = profile ? profile.name : profileId;

    // Безусловное создание run-лога ДО любых pre-flight операций
    let runLog = null;
    try {
      runLog = resolveRunLogPath(this.run.id, profileName, profileId);
      fs.mkdirSync(runLog.dir, { recursive: true });
      appendRunStage(runLog.filePath, 'profile_preflight_started', {
        runId: this.run.id,
        profileId,
        profileName,
      });
      cleanupRunLogs({ activeRunId: this.run.id });
    } catch (err) {
      if (this.options.logger) {
        this.options.logger.error({ err: err.message, runId: this.run.id, profileId }, 'Failed to create run log');
      }
      throw err;
    }

    const filePath = runLog.filePath;
    const setTaskStatus = (taskId, status, errorMessage) => {
      return this.options.updateRunTaskStatus(taskId, status, null, runLog ? filePath : null, null, errorMessage ? String(errorMessage) : null);
    };

    // Mark only first task as running, keep others queued (gray) until Python updates them
    if (tasks.length > 0) {
      await setTaskStatus(tasks[0].id, 'running');
      tasks[0].status = 'running';
      appendRunStage(filePath, 'task_status', {
        runId: this.run.id,
        profileId,
        taskId: tasks[0].id,
        projectName: tasks[0].project_name,
        status: 'running',
      });
    }

    const projectNames = tasks.map(t => t.project_name).join(',');
    const nameMatch = profileName.match(/\d+$/);
    const accountNumber = nameMatch ? parseInt(nameMatch[0], 10) : 1;
    const range = `${String(accountNumber).padStart(3, '0')}-${String(accountNumber).padStart(3, '0')}`;
    const args = [
      'main.py',
      `--token=${this.options.apiToken}`,
      `--project=${projectNames}`,
      `--range=${range}`,
      `--log-name=${this.run.id}`,
      `--run-id=${this.run.id}`,
      `--port=${this.options.mmPort}`,
    ];

    let zerionId = '';
    try {
      if (profile && profile.extensions) {
        const extensions = JSON.parse(profile.extensions);
        if (Array.isArray(extensions) && extensions.length > 0) {
          // Runtime extension IDs are no longer resolved from arbitrary
          // profile paths. Automation receives only the browser/CDP contract.
        }
      }
      appendRunStage(filePath, 'runtime_id_resolution', {
        runId: this.run.id,
        profileId,
        hasZerionId: !!zerionId,
      });
    } catch (e) {
      if (this.options.logger) {
        this.options.logger.warn({ err: e.message, profileId }, 'Runtime ID resolution failed');
      }
      appendRunStage(filePath, 'runtime_id_resolution', {
        runId: this.run.id,
        profileId,
        hasZerionId: false,
        error: e.message,
      });
    }

    if (this.options.logger) {
      this.options.logger.info({
        pythonPath: this.options.pythonPath,
        stAuto0Path: this.options.stAuto0Path,
        projectNames,
        range,
        profileId,
        profileName,
      }, 'Spawning Python process');
    }

    let child;
    let logStream;
    try {
      logStream = fs.createWriteStream(filePath, { flags: 'a' });
      logStream.on('error', (err) => {
        if (this.options.logger) {
          this.options.logger.warn({ err: err.message, profileId, runId: this.run.id }, 'Run log stream error');
        }
      });
      child = this.options.spawn(this.options.pythonPath, args, {
        cwd: this.options.stAuto0Path,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, MM_TOKEN: this.options.apiToken, ...(zerionId ? { ZERION_ID: zerionId } : {}) },
      });
      appendRunStage(filePath, 'python_spawn', { runId: this.run.id, profileId });
    } catch (err) {
      appendRunStage(filePath, 'run_error', { runId: this.run.id, profileId, phase: 'python_spawn', error: err.message });
      if (logStream) logStream.end();
      if (this.options.logger) {
        this.options.logger.error({ err: err.message, profileId, pythonPath: this.options.pythonPath }, 'Failed to spawn Python process');
      }
      for (const task of tasks) {
        await setTaskStatus(task.id, 'failed', `Python spawn: ${err.message}`);
      }
      throw err;
    }
    this.processes.set(profileId, child);

    child.stdout.pipe(logStream);
    child.stderr.pipe(logStream);

    return new Promise((resolve, reject) => {
      child.on('error', (err) => {
        logStream.end();
        this.processes.delete(profileId);
        appendRunStage(filePath, 'run_error', { runId: this.run.id, profileId, phase: 'python_exit', error: err.message });
        if (this.options.logger) {
          this.options.logger.error({ err: err.message, profileId, code: err.code }, 'Child process error');
        }
        for (const task of tasks) {
          if (task.status === 'running' || task.status === 'queued') {
            setTaskStatus(task.id, 'failed', `Python process error: ${err.message}`);
          }
        }
        reject(err);
      });

      child.on('close', async (code) => {
        logStream.end();
        this.processes.delete(profileId);
        appendRunStage(filePath, 'python_exit', { runId: this.run.id, profileId, code });
        if (this.options.logger) {
          this.options.logger.info({ code, profileId, profileName }, 'Child process exited');
        }

        const updatedTasks = await this.options.getRunTasks();
        let failedCount = 0;
        for (const task of updatedTasks) {
          if (task.profile_id === profileId && (task.status === 'running' || task.status === 'queued')) {
            setTaskStatus(task.id, 'failed', `Process exited with code ${code} but task did not finish`);
            failedCount++;
          }
        }
        if (this.options.logger && failedCount > 0) {
          this.options.logger.warn({ code, profileId, failedCount }, 'Tasks still running after process exit — marked as failed');
        }
        resolve();
      });
    });
  }

  cancel() {
    this._cancelled = true;
    removeQueuedGroupsForRun(this.run.id);

    // Clear active items for this run that are stuck awaiting child close
    for (const [pid, item] of Array.from(activeItems.entries())) {
      if (item.runId === this.run.id) {
        activeProfiles.delete(pid);
        activeProfileToRun.delete(pid);
        activeItems.delete(pid);
        const cur = runActiveCounts.get(item.runId) || 1;
        if (cur <= 1) runActiveCounts.delete(item.runId);
        else runActiveCounts.set(item.runId, cur - 1);
        try { item.reject(new Error('cancelled')); } catch (_e) { /* ignore */ }
      }
    }

    const stopPromises = [];
    if (this.options.stopProfile) {
      for (const profileId of this.processes.keys()) {
        stopPromises.push(
          Promise.resolve()
            .then(() => this.options.stopProfile(profileId))
            .catch((err) => {
              if (this.options.logger) {
                this.options.logger.warn({ err: err.message, profileId }, 'Failed to stop profile on cancel');
              }
            })
        );
      }
    }

    for (const [, child] of this.processes) {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
    this.processes.clear();
    if (this.options.updateRun) {
      this.options.updateRun(this.run.id, 'cancelled');
    }
    processQueue();
    return Promise.all(stopPromises);
  }
}

module.exports = { RunExecutor, processQueue, notifyQueueConfigChanged, acquireProfileSlot, removeQueuedGroupsForProfile, resetGlobalQueueForTests, resetStaleTasks, getGlobalParallelLimit };
