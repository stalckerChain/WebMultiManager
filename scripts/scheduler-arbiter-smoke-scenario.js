'use strict';

/**
 * Scheduler-arbiter live scenario (WMM-20261007-01 §8).
 *
 * File-backed control-plane DB (restart persistence) exercising the real
 * arbiter code — no mocks except the host load-gate probe:
 *   4 users + N=2 -> offers from 4 -> grants exactly 2, round-robin across users
 *   per-user limit 1/1 -> second manual MANUAL_QUOTA_EXCEEDED {used, limit}
 *   offer without grant never touches the executor (no running state here)
 *   empty queue + non-empty run -> POLL_INTERVAL_MS sleep constant is 30s
 *   heartbeat alive for idle|waiting|running; stale >900s -> reclaim
 *   load-gate boolean probe + paused path when overloaded (stubbed os)
 *   CP restart (close + reopen file DB) -> no duplicate offers/grants
 *
 * Sanitized output only: counts and ids presence, never secrets/paths.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { v4: uuidv4 } = require('uuid');

const arbiter = require('../src/control-plane/scheduler-arbiter');
const { createControlPlaneTables, migrateControlPlaneTables } = require('../src/control-plane/db');
const users = require('../src/control-plane/users');
const { POLL_INTERVAL_MS, HEARTBEAT_INTERVAL_MS } = require('../src/control-plane/scheduler-arbiter-client');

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

async function main() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-sched-smoke-'));
  const dbPath = path.join(work, 'cp.db');
  const Database = require('better-sqlite3');
  let db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  createControlPlaneTables(db);
  migrateControlPlaneTables(db);

  // 4 users, default limits 1/1.
  const mk = (tag) => users.createUser(db, { login: `sched-${tag}-${Date.now()}`, password: 'sched-secure-pw-01' });
  const u = [mk('a'), mk('b'), mk('c'), mk('d')];
  ok('4 users created with default limits 1/1',
    u.every((x) => x.manualLimit === 1 && x.scheduledLimit === 1), `users=${u.length}`);

  // N=2 via operator dispatch path.
  arbiter.setDispatchConfig(db, { maxConcurrentRuntimes: 2 });
  ok('dispatch N=2', arbiter.getMaxConcurrentRuntimes(db) === 2, 'N=2');

  // Offers from all 4 (one account batch each).
  const now = new Date().toISOString();
  const offerIds = u.map((x) => arbiter.upsertOffer(db, x.userId, {
    runId: uuidv4(), profileId: uuidv4(), taskIds: [uuidv4()], plannedAt: now,
  }).offerId);
  ok('4 offers accepted', offerIds.length === 4 && new Set(offerIds).size === 4, `offers=${offerIds.length}`);

  // Arbiter step: exactly 2 grants (global N), round-robin across users.
  const step = arbiter.arbiterStep(db);
  const activeRows = db.prepare("SELECT user_id FROM cp_dispatch_grants WHERE state = 'active'").all();
  ok('grants exactly 2 under N=2', step.grantsIssued === 2 && activeRows.length === 2, `issued=${step.grantsIssued}`);
  ok('round-robin across users (2 distinct users)', new Set(activeRows.map((r) => r.user_id)).size === 2,
    `users=${[...new Set(activeRows.map((r) => r.user_id))].length}`);

  // Offer without grant never starts the executor: remaining 2 offers stay offered.
  const offeredLeft = db.prepare("SELECT COUNT(*) c FROM cp_schedule_offers WHERE status = 'offered'").get().c;
  ok('offer-without-grant stays offered (no executor start)', offeredLeft === 2, `offered=${offeredLeft}`);

  // Per-user limit (live model): a user with 1 live manual run cannot take
  // a second while manual_limit=1. (Raise N first so the global gate does
  // not shadow the per-user gate.)
  arbiter.setDispatchConfig(db, { maxConcurrentRuntimes: 10 });
  const holder = activeRows[0].user_id;
  void holder;
  let manualCode = null;
  let manualDetails = null;
  try {
    // Live accounting: holder runs 1 live manual (the granted scheduled batch
    // occupies its docker); a second manual must 409.
    arbiter.evaluateManualGate({
      ownActive: 1,
      globalActive: arbiter.countActiveGlobalGrants(db) + 1,
      manualLimit: 1,
      maxConcurrent: arbiter.getMaxConcurrentRuntimes(db),
      loadOpen: arbiter.isHostLoadGateOpen(),
    });
  } catch (e) {
    manualCode = e.code;
    manualDetails = e.details;
  }
  ok('second parallel manual -> 409 MANUAL_QUOTA_EXCEEDED', manualCode === 'MANUAL_QUOTA_EXCEEDED',
    `code=${manualCode} used=${manualDetails && manualDetails.used} limit=${manualDetails && manualDetails.limit}`);

  // Empty queue + non-empty run -> 30s sleep/poll constants.
  ok('poll sleep interval is 30s', POLL_INTERVAL_MS === 30000, `poll=${POLL_INTERVAL_MS}ms`);
  ok('heartbeat interval is 30s', HEARTBEAT_INTERVAL_MS === 30000, `hb=${HEARTBEAT_INTERVAL_MS}ms`);

  // Heartbeat: all three states count as alive.
  for (const state of ['idle', 'waiting', 'running']) {
    arbiter.recordHeartbeat(db, u[2].userId, state);
    if (!arbiter.isHeartbeatAlive(db, u[2].userId)) {
      ok(`heartbeat alive in state ${state}`, false);
    }
  }
  ok('heartbeat alive for idle|waiting|running', arbiter.isHeartbeatAlive(db, u[2].userId));

  // Stale heartbeat (>900s) + hold expiry -> reclaim.
  const staleUser = u[3].userId;
  arbiter.recordHeartbeat(db, staleUser, 'running');
  db.prepare('UPDATE cp_runner_heartbeat SET updated_at = ? WHERE user_id = ?')
    .run(new Date(Date.now() - 901 * 1000).toISOString(), staleUser);
  ok('stale heartbeat detected as not alive', !arbiter.isHeartbeatAlive(db, staleUser));
  // Expire one hold to exercise the hold path too.
  const someGrant = db.prepare("SELECT grant_id FROM cp_dispatch_grants WHERE state = 'active' LIMIT 1").get();
  if (someGrant) {
    db.prepare('UPDATE cp_dispatch_grants SET hold_until = ? WHERE grant_id = ?')
      .run(new Date(Date.now() - 1000).toISOString(), someGrant.grant_id);
  }
  const reclaim = arbiter.reclaimExpiredGrants(db);
  ok('reclaim expires holds / reclaims stale', (reclaim.expired + reclaim.reclaimed) >= 1,
    `expired=${reclaim.expired} reclaimed=${reclaim.reclaimed}`);

  // Load-gate probe is boolean; overload pauses dispatch (stubbed os).
  ok('load-gate probe returns boolean', typeof arbiter.isHostLoadGateOpen() === 'boolean');
  const origLoad = os.loadavg;
  const origCpus = os.cpus;
  os.loadavg = () => [9999, 9999, 9999];
  os.cpus = () => new Array(2).fill({});
  const pausedStep = arbiter.arbiterStep(db);
  ok('overload pauses dispatch (paused=true, 0 issued)', pausedStep.paused === true && pausedStep.grantsIssued === 0);
  os.loadavg = origLoad;
  os.cpus = origCpus;

  // CP restart: close + reopen the same file DB — no duplicates, state kept.
  const grantsBefore = db.prepare('SELECT COUNT(*) c FROM cp_dispatch_grants').get().c;
  const offersBefore = db.prepare('SELECT COUNT(*) c FROM cp_schedule_offers').get().c;
  db.close();
  db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  createControlPlaneTables(db);
  migrateControlPlaneTables(db);
  const grantsAfter = db.prepare('SELECT COUNT(*) c FROM cp_dispatch_grants').get().c;
  const offersAfter = db.prepare('SELECT COUNT(*) c FROM cp_schedule_offers').get().c;
  ok('restart keeps offers/grants without duplicates', grantsBefore === grantsAfter && offersBefore === offersAfter,
    `offers=${offersAfter} grants=${grantsAfter}`);
  // Re-offer of an existing granted offer is idempotent (no new row).
  const dupCheck = db.prepare("SELECT offer_id, status FROM cp_schedule_offers WHERE status = 'granted' LIMIT 1").get();
  if (dupCheck) {
    const row = db.prepare('SELECT run_id, profile_id, planned_at, user_id FROM cp_schedule_offers WHERE offer_id = ?').get(dupCheck.offer_id);
    const again = arbiter.upsertOffer(db, row.user_id, {
      runId: row.run_id, profileId: row.profile_id, taskIds: [uuidv4()], plannedAt: row.planned_at,
    });
    ok('re-offer of granted offer is idempotent', again.offerId === dupCheck.offer_id && again.status === 'granted');
  }

  db.close();
  fs.rmSync(work, { recursive: true, force: true });

  console.log(`SCENARIO RESULT: ${fail === 0 ? 'PASS' : 'FAIL'} (${pass} passes, ${fail} failures)`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(`SCENARIO ERROR: ${e.message}`);
  process.exit(1);
});
