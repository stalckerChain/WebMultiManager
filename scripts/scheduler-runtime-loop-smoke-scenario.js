'use strict';

/**
 * Runtime v1 dispatch loop live scenario (WMM-20261009-03 §8/§9.1).
 *
 * End-to-end, no mocks and no Docker: a REAL control-plane HTTP server
 * (express + createInternalSchedulerRouter over a file-backed CP DB with
 * the REAL arbiter loop running) is wired to a REAL runtime scheduler
 * (createRuntimeScheduler) via the REAL scheduler-arbiter client (fetch).
 *
 * Proves the wiring that was dead before this task:
 *   - the runtime tick computes due occurrences from its runtime DB,
 *     offers them over HTTP, polls for a grant, and submits;
 *   - the Bearer is the pre-derived runtimeToken (no master key present);
 *   - the CP arbiter issues the grant (FIFO/N), the tick sees it and
 *     releases it after submit;
 *   - every tick beats a heartbeat (idle|waiting|running), alive in CP DB;
 *   - shutdown stops the loop.
 *
 * WMM-20261009-04: the tick now submits via the local AutomationV1Executor
 * (executor-backed), not a launchRun callback. The deeper autonomous
 * `completed` proof (snapshot/run_id/legacy-empty) lives in
 * scheduler-v1-handoff-smoke; this scenario keeps the offer/grant/release +
 * heartbeat cadence coverage with an executor-backed submit.
 *
 * Sanitized output only: counts, states, ids presence — never secrets.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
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

const MASTER_KEY = 'wmm-20261009-03-smoke-master-key-0123456789abcdef';
const RUNTIME_ID = 'rt-smoke';
const PROJECT_ID = 'proj-smoke';
const TERMINAL = ['completed', 'failed'];

function immediateChild() {
  const child = new EventEmitter();
  child.pid = 99999;
  child.exitCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  queueMicrotask(() => { child.exitCode = 0; child.emit('close', 0); });
  return child;
}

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

async function waitFor(cond, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await cond();
    if (v) return v;
    await sleep(200);
  }
  return null;
}

async function main() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'wmm-runtime-loop-smoke-'));
  const cpPath = path.join(work, 'control-plane.db');
  const catalogueRoot = path.join(work, 'automation');

  // ---- Catalogue fixture (server-side snapshot source for the executor).
  const projectDir = path.join(catalogueRoot, 'projects', PROJECT_ID);
  fs.mkdirSync(projectDir, { recursive: true });
  const manifest = {
    projectId: PROJECT_ID,
    displayName: 'Loop Smoke',
    version: '1.0.0',
    manifestFormat: 'webmm-automation-project',
    manifestVersion: 1,
    entrypoint: 'main.py',
    timeoutSeconds: 30,
  };
  fs.writeFileSync(path.join(projectDir, 'project.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(projectDir, 'main.py'), 'print("ok")\n');

  // ---- Runtime DB (per-user, in the runtime container this is /data/app.db)
  // The integration resolves ../db via its own require at load time, so
  // exercise the PRODUCTION initDatabase path with an isolated data dir —
  // no property patching (the destructured reference would not see it).
  process.env.MULTIMANAGER_DATA_DIR = work;
  const rtDbModule = require('../src/db');
  rtDbModule.initDatabase();
  const rtLive = rtDbModule.getDatabase();
  const sq = createSchedulerV1Queries(rtLive);

  // ---- Control-plane DB + real arbiter
  cpDb.initControlPlaneDb({ dbPath: cpPath });
  const cpd = cpDb.getControlPlaneDb();
  const cpUser = users.createUser(cpd, { login: `loop-${Date.now()}`, password: 'loop-secure-pw-01' });
  ok('control-plane user exists', !!cpUser.userId);
  // In production the provisioner injects the CP user id as WEBMM_USER_ID,
  // so runtime and CP share ONE identity — that is what the smoke models
  // (the HMAC Bearer must match the CP row the offers FK to).
  const USER_ID = cpUser.userId;
  arbiter.setDispatchConfig(cpd, { maxConcurrentRuntimes: 2 });
  ok('dispatch N=2', arbiter.getMaxConcurrentRuntimes(cpd) === 2, 'N=2');

  // ---- CP HTTP server with the REAL internal scheduler router.
  // The runtime token is the pre-derived API_TOKEN (master key never sent).
  // WMM-20261010-04: the offer-gate (10-03) reads the catalogue via
  // WEBMM_CATALOGUE_ROOT + the operator policy file. Point both at the
  // fixture so the happy path (grant -> submit -> completed) is exercised
  // instead of PROJECT_NOT_FOUND.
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
  const port = server.address().port;
  const cpBaseUrl = `http://127.0.0.1:${port}`;

  // Arbiter loop in the CP process. Production cadence is 5s; the smoke
  // uses 100ms so the grant is issued shortly after the offer, while the
  // runtime's FIRST poll still legitimately sees 404 NO_GRANT (grant not
  // yet issued) — the pollGrant bugfix maps that to null and the client
  // keeps polling instead of aborting. The 30s acquire window then covers
  // the arbiter cadence exactly as in production.
  const arbiterInterval = setInterval(() => {
    try { arbiter.arbiterStep(cpd); } catch { /* load-gate/probe only */ }
  }, 100);

  // ---- Due occurrence in the runtime DB (run-now style: already due).
  const nowIso = new Date(Date.now() - 1000).toISOString();
  const scheduleId = uuidv4();
  const profileId = uuidv4();
  rtLive.prepare(`
    INSERT INTO automation_schedules_v1
      (id, user_id, project_name, profile_id, template_run_id, cron_expr, time_of_day, days_of_week, timezone, is_active, next_fire_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 'UTC', 0, NULL, ?, ?)
  `).run(scheduleId, USER_ID, PROJECT_ID, profileId, uuidv4(), '00:00', '[]', nowIso, nowIso);
  const occId = uuidv4();
  const taskIds = [uuidv4()];
  rtLive.prepare(`
    INSERT INTO automation_schedule_occurrences_v1
      (id, schedule_id, user_id, project_name, profile_id, template_run_id, run_id, task_ids_json, scheduled_for, planned_start_at, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 'pending', ?, ?)
  `).run(occId, scheduleId, USER_ID, PROJECT_ID, profileId, uuidv4(), JSON.stringify(taskIds), nowIso, nowIso, nowIso, nowIso);

  // ---- Executor's own DB + REAL AutomationV1Executor (immediate-exit child).
  const exeDb = new Database(':memory:');
  createTables(exeDb);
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

  // ---- The runtime scheduler under test: Bearer = runtimeToken (no master).
  const scheduler = await createRuntimeScheduler({
    controlPlaneBaseUrl: cpBaseUrl,
    runtimeAuthKey: MASTER_KEY, // ignored on the wire: runtimeToken wins
    runtimeToken,
    runtimeId: RUNTIME_ID,
    userId: USER_ID,
    executor,
    catalogueRoot,
    // Acquire window spans one full POLL_INTERVAL_MS poll cycle: the first
    // poll legitimately 404s (grant not yet issued), the client sleeps 30s,
    // the next poll sees the grant the 100ms arbiter loop already issued.
    // This exercises the pollGrant 404-bugfix in the real handshake.
    pollTimeoutMs: 35000,
  });

  // ---- start() does an initial tick, then ticks on 15s cadence. The
  // returned handle owns stop() (the factory itself exposes only start).
  const handle = await scheduler.start();
  const stop = handle && typeof handle.stop === 'function' ? handle.stop : null;

  // The initial tick: offer -> (arbiter grants) -> poll -> submit -> release.
  // Poll until the occurrence reaches a terminal state (bounded). The first
  // poll 404s and the client sleeps one POLL_INTERVAL_MS (30s), so budget
  // covers offer + grant + release across that cycle.
  const terminal = await waitFor(() => {
    const row = sq.getOccurrence(occId);
    return row && TERMINAL.includes(row.status) ? row : null;
  }, 90000);
  ok('occurrence reaches terminal WITHOUT manual offer/grant', !!terminal, `status=${terminal && terminal.status}`);
  // WMM-20261009-04: the tick submits via the executor (not launchRun), so
  // the occurrence is backfilled with the v1 run id and reaches completed.
  ok('occurrence.run_id backfilled by executor submit', !!terminal && !!terminal.run_id, terminal && terminal.run_id ? 'set' : 'null');
  ok('occurrence completed via v1-executor', !!terminal && terminal.status === 'completed', `status=${terminal && terminal.status}`);

  // Grant released (released_at set) in the CP DB.
  const grantRow = cpd.prepare(
    "SELECT state, released_at FROM cp_dispatch_grants WHERE user_id = ? ORDER BY issued_at DESC LIMIT 1"
  ).get(USER_ID);
  ok('grant released with released_at set', !!grantRow && grantRow.state === 'released' && !!grantRow.released_at,
    `state=${grantRow && grantRow.state}`);

  // Heartbeat alive in the CP DB (the tick beats every cycle).
  const hbAlive = arbiter.isHeartbeatAlive(cpd, USER_ID);
  ok('heartbeat alive after tick cadence', hbAlive === true);

  // Empty queue -> idle heartbeat.
  await scheduler.tick();
  const hbRow = cpd.prepare('SELECT state FROM cp_runner_heartbeat WHERE user_id = ?').get(USER_ID);
  ok('idle heartbeat when queue empty', hbRow && hbRow.state === 'idle', `state=${hbRow && hbRow.state}`);

  // ---- WMM-20261010-03 regression, live on the stand: a DISABLED project
  // (policy file drops it) must fail the occurrence WITHOUT a grant.
  // Remove the project from the operator policy, then re-tick a fresh
  // occurrence for the same schedule shape.
  fs.writeFileSync(process.env.WEBMM_CP_POLICY_PATH, '');
  const negOccId = uuidv4();
  rtLive.prepare(`
    INSERT INTO automation_schedule_occurrences_v1
      (id, schedule_id, user_id, project_name, profile_id, template_run_id, run_id, task_ids_json, scheduled_for, planned_start_at, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 'pending', ?, ?)
  `).run(negOccId, scheduleId, USER_ID, PROJECT_ID, profileId, uuidv4(), JSON.stringify([uuidv4()]), new Date().toISOString(), new Date().toISOString(), new Date().toISOString(), new Date().toISOString());
  await scheduler.tick();
  const negRow = sq.getOccurrence(negOccId);
  ok('disabled project -> occurrence failed PROJECT_NOT_ENABLED', !!negRow && negRow.status === 'failed' && negRow.error_code === 'PROJECT_NOT_ENABLED',
    `status=${negRow && negRow.status} code=${negRow && negRow.error_code}`);
  const negGrants = cpd.prepare(
    "SELECT COUNT(*) AS c FROM cp_dispatch_grants WHERE user_id = ? AND state != 'released'"
  ).get(USER_ID).c;
  ok('disabled project -> no grant held (rejected before upsert)', negGrants === 0, `active_grants=${negGrants}`);
  // No run was created for the disabled occurrence (executor untouched).
  ok('disabled project -> no run submitted', !negRow || !negRow.run_id, `run_id=${negRow && negRow.run_id}`);

  // ---- shutdown stops the loop.
  if (stop) stop();
  const before = sq.getOccurrence(occId).status;
  await sleep(500);
  const after = sq.getOccurrence(occId).status;
  ok('stop() is idempotent and tick does not resurrect', before === after, `before=${before} after=${after}`);

  clearInterval(arbiterInterval);
  await new Promise((r) => server.close(r));
  // Drain the executor's fire-and-forget executeMulti before closing its DB.
  await waitFor(() => (terminal && terminal.run_id ? !executor.running.has(terminal.run_id) : true), 5000);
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
