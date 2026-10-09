/**
 * @deprecated legacy freeze — unreachable in prod, removal in slice 2
 * (WMM-20261010-01). The stAuto0 launcher path (launchRun -> RunExecutor ->
 * Windows python.exe) is frozen: routes are unmounted (410 LEGACY_GONE) and
 * the legacy scheduler is not started by default. The module stays callable
 * for tests and opt-in rollback (WEBMM_LEGACY_AUTOMATION_ENABLED=1), but any
 * call in default prod is a bypass — it is logged with frozen:true.
 */

const { spawn } = require('child_process');
const path = require('path');
const os = require('os');
const { getDatabase } = require('../db');
const { createRunQueries, createRunTaskQueries, createSystemConfigQueries, createProfileQueries } = require('../db/queries');
const { RunExecutor } = require('./index');
const { stopProfile } = require('../runtime-provider');
const { logger } = require('../logger');

function getSystemConfig(db) {
  return createSystemConfigQueries(db);
}

function resolvePaths(cfg) {
  const defaultStAuto0 = path.join(os.homedir(), 'AI', 'stAuto0');
  const defaultPython = path.join(os.homedir(), 'AI', 'stAuto0', 'venv', 'Scripts', 'python.exe');
  const stAuto0Path = cfg.get('stAuto0_path') || defaultStAuto0;
  const pythonPath = cfg.get('python_path') || defaultPython;
  return { stAuto0Path, pythonPath };
}

async function launchRun(runId, opts = {}) {
  // WMM-20261010-01 slice 1: first line, before any state touch — a call in
  // default prod is a bypass of the freeze and must be visible in logs.
  try { logger.warn({ frozen: true }, 'legacy launchRun called despite freeze'); } catch { /* ignore */ }
  const db = opts.db || getDatabase();
  const runQueries = opts.runQueries || createRunQueries(db);
  const runTaskQueries = opts.runTaskQueries || createRunTaskQueries(db);

  const run = runQueries.getById(runId);
  if (!run) throw new Error('Run not found');
  if (run.status === 'template') {
    throw new Error('Template runs cannot be started directly');
  }
  if (run.status !== 'pending') {
    throw new Error('Only pending runs can be started');
  }

  let apiToken = opts.apiToken;
  if (!apiToken) {
    try {
      apiToken = require('../api/auth').getToken();
    } catch (_e) { /* ignore */ }
  }
  if (!apiToken) throw new Error('API token is required to start runs');

  const cfg = getSystemConfig(db);
  const { stAuto0Path, pythonPath } = resolvePaths(cfg);
  const mmPort = opts.mmPort || process.env.PORT || 3000;

  runQueries.updateStatus(runId, 'running', new Date().toISOString());

  const profileQueries = createProfileQueries(db);

  const executor = new RunExecutor({ ...run, status: 'running' }, {
    stAuto0Path,
    pythonPath,
    apiToken,
    mmPort,
    spawn: opts.spawn || spawn,
    logger: opts.logger || logger,
    getRunTasks: () => Promise.resolve(runTaskQueries.getByRunId(runId)),
    updateRunTaskStatus: (taskId, status, exitCode, logPath, attempts, errorMessage) => runTaskQueries.updateStatus(taskId, status, exitCode, logPath, attempts, errorMessage),
    updateRun: (id, status, completedAt) => runQueries.updateStatus(id, status, null, completedAt),
    incrementRun: (id, success) => runQueries.incrementCompleted(id, success),
    getProfileById: (id) => Promise.resolve(profileQueries.getById(id)),
    stopProfile: (profileId) => stopProfile(profileId),
  });

  RunExecutor.instances.set(runId, executor);
  executor.start()
    .catch((err) => {
      const l = opts.logger || logger;
      l.error({ err: err.message, runId }, 'Run executor failed');
      const tasks = runTaskQueries.getByRunId(runId);
      for (const task of tasks) {
        if (task.status === 'running' || task.status === 'pending' || task.status === 'queued') {
          runTaskQueries.updateStatus(task.id, 'failed');
        }
      }
      runQueries.updateStatus(runId, 'partial', null, new Date().toISOString());
    })
    .finally(() => RunExecutor.instances.delete(runId));

  return { status: 'started', run_id: runId };
}

module.exports = { launchRun };
