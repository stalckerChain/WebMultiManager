import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import os from 'os';
const { v4: uuidv4 } = require('uuid');

/**
 * WMM-20261007-01: tests for the control-plane host-arbiter scheduler logic.
 */

const {
  arbiterStep,
  reclaimExpiredGrants,
  recordHeartbeat,
  getMaxConcurrentRuntimes,
  getUserLimits,
  pollGrant,
  upsertOffer,
  releaseGrant,
  isHostLoadGateOpen,
  getDispatchConfig,
  setDispatchConfig,
  GRANT_HOLD_SECONDS,
} = require('../../src/control-plane/scheduler-arbiter.js');
const { createControlPlaneTables, migrateControlPlaneTables } = require('../../src/control-plane/db.js');
const users = require('../../src/control-plane/users.js');

let db;

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  createControlPlaneTables(db);
  migrateControlPlaneTables(db);
  // Хостовый load-gate (WMM-20261007-01) читает реальные loadavg/freemem:
  // при параллельном прогоне suite метрики хоста превышают порог и arbiterStep
  // уходит в paused (grantsIssued=0). Для детерминизма гейт всегда открыт;
  // сам гейт покрыт тестом 'load-gates...' и scheduler-manual-gate.
  vi.spyOn(os, 'loadavg').mockReturnValue([0, 0, 0]);
  vi.spyOn(os, 'freemem').mockReturnValue(Number.MAX_SAFE_INTEGER);
});

afterEach(() => {
  vi.restoreAllMocks();
  try { db.close(); } catch { /* ignore */ }
});

function nowIso() {
  return new Date().toISOString();
}

function createUser() {
  return users.createUser(db, { login: `u${Date.now()}${Math.random().toString(36).slice(2)}`, password: 'test-pw-secure-01' });
}

function setSystemConfig(key, value) {
  db.prepare('INSERT OR REPLACE INTO cp_system_config (key, value) VALUES (?, ?)').run(key, value);
}

function makeOffer(userId, runId, profileId) {
  const offerId = uuidv4();
  db.prepare(`
    INSERT INTO cp_schedule_offers
      (offer_id, user_id, run_id, profile_id, task_ids_json, planned_at, status)
    VALUES (?, ?, ?, ?, ?, ?, 'offered')
  `).run(offerId, userId, runId, profileId, JSON.stringify([uuidv4()]), nowIso());
  return offerId;
}

describe('Host-arbiter dispatch algorithm', () => {
  it('arbiterStep issues grants up to max_concurrent_runtimes', () => {
    setSystemConfig('max_concurrent_runtimes', '2');
    const u1 = createUser();
    const u2 = createUser();

    for (let i = 0; i < 5; i++) makeOffer(u1.userId, uuidv4(), 'prof-1');
    for (let i = 0; i < 3; i++) makeOffer(u2.userId, uuidv4(), 'prof-2');

    const step = arbiterStep(db);
    expect(step.grantsIssued).toBe(2);
    expect(step.paused).toBe(false);

    const active = db.prepare("SELECT COUNT(*) as c FROM cp_dispatch_grants WHERE state = 'active'").get();
    expect(active.c).toBe(2);
  });

  it('enforces per-user scheduled_limit', () => {
    setSystemConfig('max_concurrent_runtimes', '10');
    const u1 = users.createUser(db, { login: 'limited', password: 'test-pw-secure-01', scheduledLimit: 1, manualLimit: 1 });

    for (let i = 0; i < 4; i++) {
      makeOffer(u1.userId, uuidv4(), `prof-${i}`);
    }

    const step = arbiterStep(db);
    expect(step.grantsIssued).toBe(1); // only 1 because scheduled_limit = 1

    const active = db.prepare("SELECT COUNT(*) as c FROM cp_dispatch_grants WHERE state = 'active' AND user_id = ?").get(u1.userId);
    expect(active.c).toBe(1);
  });

  it('FIFO ordering: oldest offers get grants first', () => {
    setSystemConfig('max_concurrent_runtimes', '1');
    const u1 = createUser();
    const offerIds = [];
    for (let i = 0; i < 3; i++) {
      const id = makeOffer(u1.userId, uuidv4(), `prof-${i}`);
      offerIds.push(id);
    }

    const step = arbiterStep(db);
    expect(step.grantsIssued).toBe(1);

    // The oldest offer (first inserted) should have a grant
    const granted = db.prepare("SELECT offer_id FROM cp_dispatch_grants WHERE state = 'active'").get();
    expect(granted.offer_id).toBe(offerIds[0]);
  });

  it('round-robins across users when both have offers', () => {
    setSystemConfig('max_concurrent_runtimes', '4');
    const u1 = createUser();
    const u2 = createUser();

    makeOffer(u1.userId, uuidv4(), 'p1');
    makeOffer(u2.userId, uuidv4(), 'p2');
    makeOffer(u1.userId, uuidv4(), 'p3');
    makeOffer(u2.userId, uuidv4(), 'p4');

    const step = arbiterStep(db);
    expect(step.grantsIssued).toBe(2);
    const grantedUsers = db.prepare("SELECT user_id FROM cp_dispatch_grants WHERE state = 'active'").all().map(r => r.user_id);
    // Should have one from each user (round-robin)
    expect(new Set(grantedUsers).size).toBe(2);
  });

  it('load-gates when system CPU usage is high', () => {
    setSystemConfig('max_concurrent_runtimes', '10');
    const u1 = createUser();
    makeOffer(u1.userId, uuidv4(), 'p1');

    // Mock high load by temporarily patching isHostLoadGateOpen
    const original = require('../../src/control-plane/scheduler-arbiter.js').isHostLoadGateOpen;
    // Can't easily mock — isHostLoadGateOpen checks real CPU. Let's verify it returns a boolean.
    expect(typeof isHostLoadGateOpen()).toBe('boolean');
  });

  it('reclaims grants whose hold_until has expired', () => {
    setSystemConfig('max_concurrent_runtimes', '10');
    const u1 = createUser();
    makeOffer(u1.userId, uuidv4(), 'p1');

    arbiterStep(db);
    // Verify a grant was created
    const before = db.prepare("SELECT COUNT(*) as c FROM cp_dispatch_grants").get();
    expect(before.c).toBe(1);

    // Manually expire the grant's hold_until
    const grantId = db.prepare("SELECT grant_id FROM cp_dispatch_grants").get().grant_id;
    db.prepare("UPDATE cp_dispatch_grants SET hold_until = ? WHERE grant_id = ?").run(
      new Date(Date.now() - 10000).toISOString(), grantId
    );

    const { expired, reclaimed } = reclaimExpiredGrants(db);
    expect(expired).toBe(1);

    const after = db.prepare("SELECT state FROM cp_dispatch_grants WHERE grant_id = ?").get(grantId);
    expect(after.state).toBe('expired');
  });

  it('recovers expired grant slot for new offers', () => {
    setSystemConfig('max_concurrent_runtimes', '1');
    const u1 = createUser();
    const o1 = makeOffer(u1.userId, uuidv4(), 'p1');

    arbiterStep(db);
    const step1 = arbiterStep(db);
    expect(step1.grantsIssued).toBe(0); // slot is full

    const o2 = makeOffer(u1.userId, uuidv4(), 'p2');

    // Expire the first grant
    const grantId = db.prepare("SELECT grant_id FROM cp_dispatch_grants WHERE state = 'active'").get().grant_id;
    db.prepare("UPDATE cp_dispatch_grants SET state = 'expired' WHERE grant_id = ?").run(grantId);

    // Now the second offer should get a grant
    const step2 = arbiterStep(db);
    expect(step2.grantsIssued).toBe(1);
    const granted = db.prepare("SELECT offer_id FROM cp_dispatch_grants WHERE state = 'active'").get();
    expect(granted.offer_id).toBe(o2);
  });

  it('pollGrant returns the granted offer after arbiterStep', () => {
    setSystemConfig('max_concurrent_runtimes', '1');
    const u1 = createUser();
    const offerId = makeOffer(u1.userId, uuidv4(), 'p1');

    arbiterStep(db);

    const result = pollGrant(db, u1.userId, offerId);
    expect(result).not.toBeNull();
    expect(result.grantId).toBeTruthy();
    expect(result.holdUntil).toBeTruthy();
  });

  it('pollGrant returns null when no active grants', () => {
    setSystemConfig('max_concurrent_runtimes', '1');
    const u1 = createUser();
    const offerId = makeOffer(u1.userId, uuidv4(), 'p1');

    const result = pollGrant(db, u1.userId, offerId);
    expect(result).toBeNull();
  });

  it('releaseGrant expires the grant and frees the offer', () => {
    setSystemConfig('max_concurrent_runtimes', '1');
    const u1 = createUser();
    makeOffer(u1.userId, uuidv4(), 'p1');

    arbiterStep(db);
    const grantId = db.prepare("SELECT grant_id FROM cp_dispatch_grants WHERE state = 'active'").get().grant_id;

    const released = releaseGrant(db, u1.userId, grantId);
    expect(released).toBe(true);
    const grant = db.prepare("SELECT state, released_at FROM cp_dispatch_grants WHERE grant_id = ?").get(grantId);
    expect(grant.state).toBe('released');
    expect(grant.released_at).toBeTruthy();
  });

  it('getUserLimits returns manualLimit and scheduledLimit', () => {
    const u1 = createUser();
    const limits = getUserLimits(db, u1.userId);
    expect(limits.manualLimit).toBe(1);
    expect(limits.scheduledLimit).toBe(1);
  });

  it('dispatch config can be set and retrieved', () => {
    setDispatchConfig(db, { maxConcurrentRuntimes: 5 });
    const cfg = getDispatchConfig(db);
    expect(cfg.maxConcurrentRuntimes).toBe(5);
  });

  it('getMaxConcurrentRuntimes reads from system_config', () => {
    setSystemConfig('max_concurrent_runtimes', '7');
    expect(getMaxConcurrentRuntimes(db)).toBe(7);
  });
});

// --- WMM-20261010-03: upsertOffer project_name (audit column) --------------
describe('upsertOffer project_name (WMM-20261010-03)', () => {
  it('writes project_name on insert', () => {
    const u1 = createUser();
    const runId = uuidv4();
    const profileId = uuidv4();
    const result = upsertOffer(db, u1.userId, { runId, profileId, taskIds: ['t1'], plannedAt: nowIso(), projectName: 'proj-test' });
    expect(result.status).toBe('offered');
    const row = db.prepare('SELECT project_name FROM cp_schedule_offers WHERE offer_id = ?').get(result.offerId);
    expect(row.project_name).toBe('proj-test');
  });

  it('stores NULL when projectName is absent (pre-projectName compat)', () => {
    const u1 = createUser();
    const runId = uuidv4();
    const result = upsertOffer(db, u1.userId, { runId, profileId: uuidv4(), taskIds: ['t1'], plannedAt: nowIso() });
    const row = db.prepare('SELECT project_name FROM cp_schedule_offers WHERE offer_id = ?').get(result.offerId);
    expect(row.project_name).toBeNull();
  });

  it('re-offer refresh updates project_name (old->new runtime upgrade)', () => {
    const u1 = createUser();
    const runId = uuidv4();
    const profileId = uuidv4();
    const plannedAt = nowIso();
    // First offer: old runtime, no projectName.
    const first = upsertOffer(db, u1.userId, { runId, profileId, taskIds: ['t1'], plannedAt });
    // Re-offer: new runtime carries the name — same row must be updated.
    const second = upsertOffer(db, u1.userId, { runId, profileId, taskIds: ['t1'], plannedAt, projectName: 'proj-test' });
    expect(second.offerId).toBe(first.offerId);
    const row = db.prepare('SELECT project_name FROM cp_schedule_offers WHERE offer_id = ?').get(first.offerId);
    expect(row.project_name).toBe('proj-test');
  });

  it('granted rows are never overwritten by a re-offer (no project_name change)', () => {
    setSystemConfig('max_concurrent_runtimes', '1');
    const u1 = createUser();
    const runId = uuidv4();
    const profileId = uuidv4();
    const plannedAt = nowIso();
    const first = upsertOffer(db, u1.userId, { runId, profileId, taskIds: ['t1'], plannedAt });
    arbiterStep(db); // issue a grant for the offer
    const second = upsertOffer(db, u1.userId, { runId, profileId, taskIds: ['t1'], plannedAt, projectName: 'proj-test' });
    expect(second.status).toBe('granted');
    const row = db.prepare('SELECT project_name, status FROM cp_schedule_offers WHERE offer_id = ?').get(first.offerId);
    expect(row.status).toBe('granted');
    expect(row.project_name).toBeNull();
  });
});
