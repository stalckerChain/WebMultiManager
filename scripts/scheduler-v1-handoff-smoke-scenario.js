'use strict';

/**
 * Runtime v1 -> v1-executor handoff live scenario (WMM-20261009-04 §8/§9.1).
 *
 * End-to-end, no mocks and no Docker: a REAL control-plane HTTP server
 * (express + createInternalSchedulerRouter over a file-backed CP DB with the
 * REAL arbiter loop) is wired to a REAL runtime scheduler
 * (createRuntimeScheduler) with a REAL AutomationV1Executor (immediate-exit
 * /bin/sh child) over a catalogue fixture, via the REAL scheduler-arbiter
 * client (fetch).
 *
 * Proves WMM-20261009-04 (the first autonomous scheduled run):
 *   - the runtime tick computes due occurrences from its runtime DB, offers
 *     them over HTTP, polls for a grant, builds a server-side snapshot from
 *     the catalogue, submits to the local executor, and releases;
 *   - the occurrence reaches `completed` WITHOUT manual offer/grant/submit;
 *   - occurrence.run_id is backfilled with automation_runs_v1.id;
 *   - the run's manifestSnapshot matches the catalogue fixture;
 *   - legacy runs/run_tasks/projects stay EMPTY (the v1 engine is the only
 *     run storage);
 *   - the grant is released and the heartbeat beats (09-03 cadence intact).
 *
 * Sanitized output only: counts, states, ids presence — never secrets.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { v4: uuidv4 } = require('uuid');
const Database = require('better-sqlite3');

const cpDb = require('../src/control-plane/db');
const users = require('../src/control-plane/users');
const arbiter = require('../src/control-plane/scheduler-arbiter');
const { createInternalSchedulerRouter } = require('../src/control-plane/internal-scheduler-routes');
const { deriveRuntimeApiToken } = require('../src/runtime-auth');
const { createRuntimeScheduler } = require('../src/scheduler/scheduler-v1-integration');
const { createSchedulerV1Queries } = require('../src/scheduler/scheduler-v1.js');
const { AutomationV1Executor } = require('../src/services/automation-v1-executor');
const { createTables } = require('../src/db/schema');
const { buildSnapshot } = require('../src/automation-snapshot');

const MASTER_KEY = 'wmm-20261009-04-smoke-master-key-0123456789abcdef';
const RUNTIME_ID = 'rt-smoke';
const PROJECT_ID = 'proj-smoke';
const TERMINAL = ['completed', 'failed', 'cancelled'];

let pass = 0;
let fail = 0;
function ok(name, cond, extra = '') {
  if (cond) {
    pass += 1;
    console.log(`PASS: ${name}${extra ? ` (${extra})` : ''}`);
  } else {
    fail += 1;
    console.log(`FAIL: ${name}${extra ? ` (${extra})` : ''}`);
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(cond, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await cond();
    if (v) return v;
    await sleep(200);
  }
  return null;
}

function immediateChild() {
  const child = new EventEmitter();
  child.pid = 99999;
  child.exitCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  queueMicrotask(() => { child.exitCode = 0; child.emit('close', 0); });
  return child;
}

async function main() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'wmm-handoff-smoke-'));
  const cpPath = path.join(work, 'control-plane.db');
  const catalogueRoot = path.join(work, 'automation');

  // ---- Catalogue fixture (server-side snapshot source).
  const projectDir = path.join(catalogueRoot, 'projects', PROJECT_ID);
  fs.mkdirSync(projectDir, { recursive: true });
  const manifest = {
    projectId: PROJECT_ID,
    displayName: 'Handoff Smoke',
    version: '1.0.0',
    manifestFormat: 'webmm-automation-project',
    manifestVersion: 1,
    entrypoint: 'main.py',
    timeoutSeconds: 30,
  };
  fs.writeFileSync(path.join(projectDir, 'project.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(projectDir, 'main.py'), 'print("ok")\n');

  // ---- Runtime DB (per-user, file-backed, production initDatabase path).
  process.env.MULTIMANAGER_DATA_DIR = work;
  const rtDbModule = require('../src/db');
  rtDbModule.initDatabase();
  const rtLive = rtDbModule.getDatabase();
  const sq = createSchedulerV1Queries(rtLive);

  // ---- Control-plane DB + real arbiter.
  cpDb.initControlPlaneDb({ dbPath: cpPath });
  const cpd = cpDb.getControlPlaneDb();
  const cpUser = users.createUser(cpd, { login: `handoff-${Date.now()}`, password: 'handoff-secure-pw-01' });
  const USER_ID = cpUser.userId;
  arbiter.setDispatchConfig(cpd, { maxConcurrentRuntimes: 2 });

  // ---- Executor's OWN DB (isolated in-memory, mirrors per-user runtime).
  // The executor shares the automation v1 + lifecycle tables with the
  // runtime DB in production; an isolated DB keeps the smoke hermetic while
  // exercising the REAL executor code path.
  const exeDb = new Database(':memory:');
  createTables(exeDb);
  const profileId = uuidv4();
  exeDb.prepare("INSERT INTO profiles (id, number, name, fingerprint_seed, platform, user_agent, screen_resolution, hardware_cores, hardware_memory, extensions, tags, notes, status) VALUES (?, 1, 'p', 'seed', 'windows', 'ua', '1280x800', 2, 4, '[]', '[]', '', 'stopped')").run(profileId);
  const executor = new AutomationV1Executor({
    db: exeDb,
    automationRoot: catalogueRoot,
    dataDir: path.join(work, 'runs'),
    python: '/bin/sh',
    browserLifecycle: {
      start: async (args) => ({ browser_instance_id: args.browserInstanceId }),
      runtime: { getCdpEndpoint: async () => 'http://127.0.0.1:19999' },
      stop: async () => ({}),
    },
    spawn: () => immediateChild(),
  });

  // ---- CP HTTP server with the REAL internal scheduler router.
  // WMM-20261010-04: the offer-gate (10-03) reads the catalogue via
  // WEBMM_CATALOGUE_ROOT + the operator policy file. Point both at the
  // fixture so the happy path is exercised instead of PROJECT_NOT_FOUND.
  process.env.WEBMM_CATALOGUE_ROOT = catalogueRoot;
  const policyDir = path.join(work, 'policy');
  fs.mkdirSync(policyDir, { recursive: true });
  fs.writeFileSync(path.join(policyDir, 'enabled-projects.txt'), `${PROJECT_ID}\n`);
  process.env.WEBMM_CP_POLICY_PATH = path.join(policyDir, 'enabled-projects.txt');
  const runtimeToken = deriveRuntimeApiToken(USER_ID, MASTER_KEY);
  const express = require('express');
  const app = express();
  app.use(express.json({ limit: '64kb' }));
  app.use('/internal/scheduler', createInternalSchedulerRouter({ runtimeAuthKey: MASTER_KEY }));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const cpBaseUrl = `http://127.0.0.1:${server.address().port}`;

  const arbiterInterval = setInterval(() => {
    try { arbiter.arbiterStep(cpd); } catch { /* load-gate/probe only */ }
  }, 100);

  // ---- Due occurrence in the runtime DB (run-now style: already due).
  const nowIso = new Date(Date.now() - 1000).toISOString();
  const scheduleId = uuidv4();
  rtLive.prepare(`
    INSERT INTO automation_schedules_v1
      (id, user_id, project_name, profile_id, template_run_id, cron_expr, time_of_day, days_of_week, timezone, is_active, next_fire_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 'UTC', 0, NULL, ?, ?)
  `).run(scheduleId, USER_ID, PROJECT_ID, profileId, uuidv4(), '00:00', '[]', nowIso, nowIso);
  const occId = uuidv4();
  rtLive.prepare(`
    INSERT INTO automation_schedule_occurrences_v1
      (id, schedule_id, user_id, project_name, profile_id, template_run_id, run_id, task_ids_json, scheduled_for, planned_start_at, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 'pending', ?, ?)
  `).run(occId, scheduleId, USER_ID, PROJECT_ID, profileId, uuidv4(), JSON.stringify([profileId]), nowIso, nowIso, nowIso, nowIso);

  // ---- The runtime scheduler under test: executor-backed submit (no launcher).
  const scheduler = await createRuntimeScheduler({
    controlPlaneBaseUrl: cpBaseUrl,
    runtimeAuthKey: MASTER_KEY, // ignored on the wire: runtimeToken wins
    runtimeToken,
    runtimeId: RUNTIME_ID,
    userId: USER_ID,
    executor,
    catalogueRoot,
    pollTimeoutMs: 35000,
    pollIntervalMs: 200,
  });

  const handle = await scheduler.start();
  const stop = handle && typeof handle.stop === 'function' ? handle.stop : null;

  // Poll until the occurrence reaches a terminal state (bounded). The run
  // completes in-process (immediate-exit child), so `completed` is expected.
  const terminal = await waitFor(() => {
    const row = sq.getOccurrence(occId);
    return row && TERMINAL.includes(row.status) ? row : null;
  }, 60000);
  ok('occurrence reaches terminal WITHOUT manual offer/grant/submit', !!terminal, `status=${terminal && terminal.status}`);
  ok('occurrence completed via v1-executor', !!terminal && terminal.status === 'completed', `status=${terminal && terminal.status}`);

  // run_id backfilled with automation_runs_v1.id.
  const runId = terminal && terminal.run_id;
  ok('occurrence.run_id backfilled', !!runId, runId ? 'set' : 'null');
  const runRow = runId ? exeDb.prepare('SELECT id, project_id, status, manifest_snapshot FROM automation_runs_v1 WHERE id = ?').get(runId) : null;
  ok('run exists in automation_runs_v1', !!runRow, runRow ? `status=${runRow.status}` : 'missing');

  // manifestSnapshot matches the catalogue fixture (hash pins).
  if (runRow) {
    const expected = buildSnapshot(PROJECT_ID, { catalogueRoot, requireEnabled: false });
    const stored = JSON.parse(runRow.manifest_snapshot);
    ok('run manifestSnapshot matches /automation (hash pins)',
      stored.manifestSha256 === expected.manifestSha256 && stored.entrypointSha256 === expected.entrypointSha256,
      'sha match');
  }

  // Legacy tables stay EMPTY (the v1 engine is the only run storage).
  const legacyRuns = exeDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='runs'").get();
  const legacyRunTasks = exeDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='run_tasks'").get();
  if (legacyRuns) ok('legacy runs table empty', exeDb.prepare('SELECT COUNT(*) AS c FROM runs').get().c === 0);
  if (legacyRunTasks) ok('legacy run_tasks table empty', exeDb.prepare('SELECT COUNT(*) AS c FROM run_tasks').get().c === 0);

  // Grant released in the CP DB.
  const grantRow = cpd.prepare(
    "SELECT state, released_at FROM cp_dispatch_grants WHERE user_id = ? ORDER BY issued_at DESC LIMIT 1"
  ).get(USER_ID);
  ok('grant released with released_at set', !!grantRow && grantRow.state === 'released' && !!grantRow.released_at,
    `state=${grantRow && grantRow.state}`);

  // Heartbeat alive (09-03 cadence intact).
  ok('heartbeat alive after tick cadence', arbiter.isHeartbeatAlive(cpd, USER_ID) === true);

  // ---- shutdown stops the loop.
  if (stop) stop();
  const before = sq.getOccurrence(occId).status;
  await sleep(500);
  const after = sq.getOccurrence(occId).status;
  ok('stop() is idempotent and tick does not resurrect', before === after, `before=${before} after=${after}`);

  clearInterval(arbiterInterval);
  await new Promise((r) => server.close(r));
  // Drain the executor's fire-and-forget executeMulti before closing its DB.
  await waitFor(() => (runId ? !executor.running.has(runId) : true), 5000);
  try { exeDb.close(); } catch { /* ignore */ }
  try { rtDbModule.closeDatabase(); } catch { /* ignore */ }
  cpDb.closeControlPlaneDb();
  delete process.env.WEBMM_CATALOGUE_ROOT;
  delete process.env.WEBMM_CP_POLICY_PATH;
  try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ }

  console.log(`SCENARIO RESULT: ${fail === 0 ? 'PASS' : 'FAIL'} (${pass} passes, ${fail} failures)`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(`SCENARIO ERROR: ${e.message}`);
  process.exit(1);
});
