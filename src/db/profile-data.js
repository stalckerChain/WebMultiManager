'use strict';

// WMM-20261013-01: opaque per-profile KV query layer (port of MM P-2).
// SQL lives only here (AGENTS_COMMON.md §5). The runtime stores the value
// byte-for-byte as canonical JSON text and never interprets it; parsing
// happens in the route layer. No listing operation exists by design.

function createProfileDataQueries(db) {
  const getStmt = db.prepare('SELECT profile_id, value, updated_at FROM profile_data WHERE profile_id = ?');
  const upsertStmt = db.prepare(`INSERT INTO profile_data (profile_id, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(profile_id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`);
  const removeStmt = db.prepare('DELETE FROM profile_data WHERE profile_id = ?');

  return {
    // Raw row {profile_id, value, updated_at} or null — parsing is the caller's job.
    get(profileId) {
      return getStmt.get(profileId) || null;
    },
    upsert(profileId, canonicalJson, updatedAt) {
      upsertStmt.run(profileId, canonicalJson, updatedAt);
      return getStmt.get(profileId);
    },
    remove(profileId) {
      const result = removeStmt.run(profileId);
      return result.changes > 0;
    },
  };
}

module.exports = { createProfileDataQueries };
