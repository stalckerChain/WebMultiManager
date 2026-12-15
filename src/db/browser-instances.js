'use strict';

/**
 * Durable manual browser lifecycle persistence (WMM-20260922-03 §4).
 *
 * Lives in the per-user runtime SQLite volume only, never in control-plane DB.
 * - browser_instances: one row per start attempt (including terminal rows,
 *   bounded retention via pruneTerminal).
 * - profile_leases: only non-terminal leases. PRIMARY KEY(profile_id) is the
 *   transaction-safe invariant "at most one non-terminal lease per profile":
 *   a conflicting/retried Start fails on INSERT and maps to 409 PROFILE_BUSY
 *   without spawning, allocating or replacing the lease. No in-memory
 *   check-then-insert is relied upon.
 *
 * ownerId is an opaque session/user-operation identity, never cookie/token.
 * Process identity/display/ports/CDP/stream target are never persisted here;
 * they stay runtime-private in the in-memory registry.
 */

const TERMINAL_INSTANCE_STATES = Object.freeze(['stopped', 'failed']);
const NON_TERMINAL_INSTANCE_STATES = Object.freeze(['starting', 'running', 'stopping', 'orphaned']);

const TERMINAL_RETENTION_PER_PROFILE = 20;

function nowIso() {
  return new Date().toISOString();
}

function ensureTables(db) {
  const { BROWSER_LIFECYCLE_TABLES_SQL } = require('./schema');
  db.exec(BROWSER_LIFECYCLE_TABLES_SQL);
  // WMM-20261216-01: additive running_at guard for DBs created before the
  // slice (ensureTables may run ahead of a migrateTables pass in tests).
  const cols = db.pragma('table_info(browser_instances)').map((row) => row.name);
  if (!cols.includes('running_at')) {
    db.exec('ALTER TABLE browser_instances ADD COLUMN running_at TEXT');
  }
}

function busyError(profileId) {
  const err = new Error(`Profile ${profileId} is busy`);
  err.code = 'PROFILE_BUSY';
  err.profileId = profileId;
  return err;
}

function isConstraintError(err) {
  if (!err) return false;
  const code = String(err.code || '');
  const msg = String(err.message || '');
  return code.includes('SQLITE_CONSTRAINT') || msg.includes('UNIQUE constraint') || msg.includes('PRIMARY KEY');
}

function createBrowserLifecycleQueries(db) {
  if (!db) throw new Error('createBrowserLifecycleQueries requires a database');

  const insertInstance = db.prepare(`
    INSERT INTO browser_instances
      (browser_instance_id, profile_id, owner_type, owner_id, state, started_at, updated_at, stopped_at, runtime_type, failure_code, failure_message)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const getInstanceStmt = db.prepare('SELECT * FROM browser_instances WHERE browser_instance_id = ?');
  const getActiveForProfileStmt = db.prepare(`
    SELECT * FROM browser_instances
    WHERE profile_id = ? AND state IN ('starting','running','stopping','orphaned')
    ORDER BY started_at DESC, rowid DESC LIMIT 1
  `);
  const getLatestForProfileStmt = db.prepare(`
    SELECT * FROM browser_instances WHERE profile_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1
  `);
  const listNonTerminalStmt = db.prepare(`
    SELECT * FROM browser_instances WHERE state IN ('starting','running','stopping','orphaned') ORDER BY started_at
  `);
  const updateInstanceStmt = db.prepare(`
    UPDATE browser_instances SET state = ?, updated_at = ?, stopped_at = ?, failure_code = ?, failure_message = ?
    WHERE browser_instance_id = ?
  `);
  // WMM-20261216-01: markRunning additionally stamps running_at (the durable
  // "became running" moment used by the start-duration aggregate, TS §23.3).
  // Other transitions never touch running_at.
  const markRunningStmt = db.prepare(`
    UPDATE browser_instances SET state = 'running', updated_at = ?, running_at = ?, stopped_at = NULL, failure_code = NULL, failure_message = NULL
    WHERE browser_instance_id = ?
  `);
  const getLeaseStmt = db.prepare('SELECT * FROM profile_leases WHERE profile_id = ?');
  const insertLeaseStmt = db.prepare(`
    INSERT INTO profile_leases
      (profile_id, owner_type, owner_id, browser_instance_id, state, acquired_at, heartbeat_at, released_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const updateLeaseStmt = db.prepare(`
    UPDATE profile_leases SET state = ?, heartbeat_at = ?, updated_at = ? WHERE profile_id = ?
  `);
  const deleteLeaseStmt = db.prepare('DELETE FROM profile_leases WHERE profile_id = ?');
  const deleteTerminalInstanceStmt = db.prepare("DELETE FROM browser_instances WHERE browser_instance_id = ? AND state IN ('stopped', 'failed')");
  const listLeasesStmt = db.prepare('SELECT * FROM profile_leases ORDER BY acquired_at');

  function getInstance(browserInstanceId) {
    if (!browserInstanceId) return null;
    try {
      return getInstanceStmt.get(browserInstanceId) || null;
    } catch {
      return null;
    }
  }

  function getActiveForProfile(profileId) {
    try {
      return getActiveForProfileStmt.get(profileId) || null;
    } catch {
      return null;
    }
  }

  function getLatestForProfile(profileId) {
    try {
      return getLatestForProfileStmt.get(profileId) || null;
    } catch {
      return null;
    }
  }

  function getLease(profileId) {
    try {
      return getLeaseStmt.get(profileId) || null;
    } catch {
      return null;
    }
  }

  function hasActiveLease(profileId) {
    return getLease(profileId) !== null;
  }

  /**
   * Atomically validate + create starting instance + acquire lease.
   * Throws PROFILE_BUSY on lease conflict (including automation-shaped
   * fixture rows: manual never seizes them, they just block).
   */
  function acquire(profileId, { ownerType = 'manual', ownerId = null, browserInstanceId, runtimeType = 'LocalXvfbRuntime', at = null } = {}) {
    if (!profileId || !browserInstanceId) {
      throw busyError(profileId);
    }
    const ts = at || nowIso();
    const tx = db.transaction(() => {
      insertInstance.run(
        browserInstanceId, profileId, ownerType, ownerId, 'starting',
        ts, ts, null, runtimeType, null, null,
      );
      insertLeaseStmt.run(
        profileId, ownerType, ownerId, browserInstanceId, 'acquiring',
        ts, ts, null, ts,
      );
    });
    try {
      tx();
    } catch (err) {
      if (isConstraintError(err)) throw busyError(profileId);
      throw err;
    }
    return { browserInstanceId, profileId, state: 'starting' };
  }

  function markRunning(browserInstanceId, at = null) {
    const ts = at || nowIso();
    const row = getInstance(browserInstanceId);
    if (!row) return null;
    markRunningStmt.run(ts, ts, browserInstanceId);
    try {
      const lease = getLeaseStmt.get(row.profile_id);
      if (lease && lease.browser_instance_id === browserInstanceId) {
        updateLeaseStmt.run('active', ts, ts, row.profile_id);
      }
    } catch { /* ignore */ }
    return getInstance(browserInstanceId);
  }

  function markStopping(browserInstanceId, at = null) {
    const ts = at || nowIso();
    const row = getInstance(browserInstanceId);
    if (!row) return null;
    if (TERMINAL_INSTANCE_STATES.includes(row.state)) return row;
    updateInstanceStmt.run('stopping', ts, row.stopped_at, row.failure_code, row.failure_message, browserInstanceId);
    try {
      const lease = getLeaseStmt.get(row.profile_id);
      if (lease && lease.browser_instance_id === browserInstanceId) {
        updateLeaseStmt.run('releasing', ts, ts, row.profile_id);
      }
    } catch { /* ignore */ }
    return getInstance(browserInstanceId);
  }

  /**
   * Commit terminal state, then release the lease in the same transaction.
   * The lease never disappears before cleanup commits.
   */
  function settleTerminal(browserInstanceId, { state = 'stopped', failureCode = null, failureMessage = null, at = null } = {}) {
    const ts = at || nowIso();
    const row = getInstance(browserInstanceId);
    if (!row) return null;
    const tx = db.transaction(() => {
      updateInstanceStmt.run(state, ts, ts, failureCode, failureMessage, browserInstanceId);
      const lease = getLeaseStmt.get(row.profile_id);
      if (lease && lease.browser_instance_id === browserInstanceId) {
        deleteLeaseStmt.run(row.profile_id);
      }
    });
    tx();
    pruneTerminal(row.profile_id);
    return getInstance(browserInstanceId);
  }

  function releaseLeaseForInstance(browserInstanceId) {
    const row = getInstance(browserInstanceId);
    if (!row) return false;
    const lease = getLease(row.profile_id);
    if (lease && lease.browser_instance_id === browserInstanceId) {
      deleteLeaseStmt.run(row.profile_id);
      return true;
    }
    return false;
  }

  // Setup-only reservations never represented an actual browser attempt.
  function discardTerminalInstance(browserInstanceId) {
    return deleteTerminalInstanceStmt.run(browserInstanceId).changes > 0;
  }

  function listNonTerminalInstances() {
    try {
      return listNonTerminalStmt.all();
    } catch {
      return [];
    }
  }

  function listLeases() {
    try {
      return listLeasesStmt.all();
    } catch {
      return [];
    }
  }

  function pruneTerminal(profileId, keep = TERMINAL_RETENTION_PER_PROFILE) {
    try {
      const rows = db.prepare(`
        SELECT browser_instance_id FROM browser_instances
        WHERE profile_id = ? AND state IN ('stopped','failed')
        ORDER BY stopped_at DESC, updated_at DESC, rowid DESC
      `).all(profileId);
      if (rows.length > keep) {
        const stale = rows.slice(keep);
        const del = db.prepare('DELETE FROM browser_instances WHERE browser_instance_id = ?');
        const tx = db.transaction((items) => {
          for (const r of items) del.run(r.browser_instance_id);
        });
        tx(stale);
      }
    } catch { /* ignore */ }
  }

  return {
    getInstance,
    getActiveForProfile,
    getLatestForProfile,
    getLease,
    hasActiveLease,
    acquire,
    markRunning,
    markStopping,
    settleTerminal,
    releaseLeaseForInstance,
    discardTerminalInstance,
    listNonTerminalInstances,
    listLeases,
    pruneTerminal,
  };
}

module.exports = {
  createBrowserLifecycleQueries,
  ensureTables,
  TERMINAL_INSTANCE_STATES,
  NON_TERMINAL_INSTANCE_STATES,
  TERMINAL_RETENTION_PER_PROFILE,
};
