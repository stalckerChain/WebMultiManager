import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
const { v4: uuidv4 } = require('uuid');

/**
 * WMM-20261009-02: read-only dispatch-status readers (no schema change).
 */

const {
  getActiveGrantsForUser,
  getHeartbeat,
  listRunners,
  recordHeartbeat,
  isHeartbeatAlive,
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
});

afterEach(() => {
  try { db.close(); } catch { /* ignore */ }
});

function createUser() {
  return users.createUser(db, { login: `u${Date.now()}${Math.random().toString(36).slice(2)}`, password: 'test-pw-secure-01' });
}

function futureIso(sec = 900) {
  return new Date(Date.now() + sec * 1000).toISOString();
}

function addOffer(userId, profileId = 'prof-1') {
  const offerId = uuidv4();
  db.prepare(
    'INSERT INTO cp_schedule_offers (offer_id, user_id, run_id, profile_id, task_ids_json, planned_at, status) ' +
    "VALUES (?, ?, ?, ?, ?, ?, 'offered')"
  ).run(offerId, userId, uuidv4(), profileId, JSON.stringify([uuidv4()]), new Date().toISOString());
  return offerId;
}

function addGrant(userId, offerId, { state = 'active', holdUntil = futureIso(), released = false } = {}) {
  const grantId = uuidv4();
  db.prepare(
    'INSERT INTO cp_dispatch_grants (grant_id, user_id, offer_id, issued_at, hold_until, released_at, state) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(grantId, userId, offerId, new Date().toISOString(), holdUntil, released ? new Date().toISOString() : null, state);
  return grantId;
}

describe('dispatch-status readers (WMM-20261009-02)', () => {
  it('getActiveGrantsForUser returns only own active grants with joined profileId', () => {
    const a = createUser();
    const b = createUser();
    const offerA = addOffer(a.userId, 'prof-A');
    const offerB = addOffer(b.userId, 'prof-B');
    const grantA = addGrant(a.userId, offerA);
    addGrant(b.userId, offerB);
    addGrant(a.userId, addOffer(a.userId), { state: 'released', released: true });
    addGrant(a.userId, addOffer(a.userId), { state: 'expired' });

    const mine = getActiveGrantsForUser(db, a.userId);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ grantId: grantA, offerId: offerA, profileId: 'prof-A' });
    expect(typeof mine[0].holdUntil).toBe('string');
    expect(getActiveGrantsForUser(db, b.userId)).toHaveLength(1);
    expect(getActiveGrantsForUser(db, 'no-such-user')).toEqual([]);
  });

  it('getHeartbeat is null without beats, alive after a beat', () => {
    const a = createUser();
    expect(getHeartbeat(db, a.userId)).toBeNull();
    recordHeartbeat(db, a.userId, 'running');
    const hb = getHeartbeat(db, a.userId);
    expect(hb.state).toBe('running');
    expect(hb.alive).toBe(true);
    expect(isHeartbeatAlive(db, a.userId)).toBe(true);
    expect(typeof hb.updatedAt).toBe('string');
  });

  it('listRunners shows logins (no userIds/ports/paths) with liveness and grant counts', () => {
    const a = createUser();
    const b = createUser();
    recordHeartbeat(db, a.userId, 'running');
    recordHeartbeat(db, b.userId, 'idle');
    addGrant(a.userId, addOffer(a.userId));
    addGrant(a.userId, addOffer(a.userId));

    const runners = listRunners(db);
    expect(runners).toHaveLength(2);
    const ra = runners.find((r) => r.activeGrants === 2);
    expect(ra.alive).toBe(true);
    expect(ra.state).toBe('running');
    for (const r of runners) {
      expect(Object.keys(r).sort()).toEqual(['activeGrants', 'alive', 'login', 'state', 'updatedAt']);
    }
    const text = JSON.stringify(runners);
    expect(text).not.toMatch(/password|secret|token|socket|\/var\/|\/run\/|\.sock/i);
  });
});
