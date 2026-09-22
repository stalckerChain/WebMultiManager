import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const cpDb = require('../../src/control-plane/db.js');
const users = require('../../src/control-plane/users.js');
const sessions = require('../../src/control-plane/sessions.js');
const userIds = require('../../src/control-plane/user-ids.js');

let tmpDir;
let database;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-cp-'));
  process.env.WEBMM_CP_DB_PATH = path.join(tmpDir, 'cp.db');
  database = cpDb.initControlPlaneDb();
});

afterEach(() => {
  try { cpDb.closeControlPlaneDb(); } catch { /* ignore */ }
  delete process.env.WEBMM_CP_DB_PATH;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('sessions and userId validation', () => {
  it('creates random server-side sessions, stores only hashes', () => {
    users.ensureBootstrapAdmin(database, {
      WEBMM_BOOTSTRAP_ADMIN_LOGIN: 'admin',
      WEBMM_BOOTSTRAP_ADMIN_PASSWORD: 'supersecure-password-1',
    });
    const alice = users.createUser(database, { login: 'alice', password: 'alice-secure-pw-01' });
    const s1 = sessions.createSession(database, { userId: alice.userId });
    const s2 = sessions.createSession(database, { userId: alice.userId });
    expect(s1.rawId).not.toBe(s2.rawId);
    const rows = database.prepare('SELECT session_hash FROM cp_sessions WHERE user_id = ?').all(alice.userId);
    for (const row of rows) {
      expect(row.session_hash).not.toContain(s1.rawId);
      expect(row.session_hash).not.toContain(s2.rawId);
    }
    expect(sessions.verifySession(database, s1.rawId).user.user_id).toBe(alice.userId);
  });

  it('rotates the CSRF token without storing plaintext', () => {
    users.ensureBootstrapAdmin(database, {
      WEBMM_BOOTSTRAP_ADMIN_LOGIN: 'admin',
      WEBMM_BOOTSTRAP_ADMIN_PASSWORD: 'supersecure-password-1',
    });
    const alice = users.createUser(database, { login: 'alice', password: 'alice-secure-pw-01' });
    const s = sessions.createSession(database, { userId: alice.userId });
    // Old login-time token works before rotation.
    expect(sessions.verifyCsrf(database, s.rawId, s.csrfToken)).toBe(true);
    const rotated = sessions.rotateCsrf(database, s.rawId);
    expect(typeof rotated).toBe('string');
    expect(rotated).not.toBe(s.csrfToken);
    // Previous token is dead, the rotated one verifies.
    expect(sessions.verifyCsrf(database, s.rawId, s.csrfToken)).toBe(false);
    expect(sessions.verifyCsrf(database, s.rawId, rotated)).toBe(true);
    // Unknown/revoked sessions rotate to null.
    expect(sessions.rotateCsrf(database, 'nope')).toBeNull();
    sessions.revokeSession(database, s.rawId);
    expect(sessions.rotateCsrf(database, s.rawId)).toBeNull();
  });

  it('expires sessions and revokes on logout', () => {
    users.ensureBootstrapAdmin(database, {
      WEBMM_BOOTSTRAP_ADMIN_LOGIN: 'admin',
      WEBMM_BOOTSTRAP_ADMIN_PASSWORD: 'supersecure-password-1',
    });
    const bob = users.createUser(database, { login: 'bob', password: 'bob-secure-pw-01' });
    const s = sessions.createSession(database, { userId: bob.userId, ttlMs: 1 });
    // Force expiry into the past.
    database.prepare('UPDATE cp_sessions SET expires_at = ? WHERE session_hash = ?')
      .run(new Date(Date.now() - 1000).toISOString(), sessions.sha256Hex(s.rawId));
    expect(sessions.verifySession(database, s.rawId)).toBeNull();
    const live = sessions.createSession(database, { userId: bob.userId });
    expect(sessions.verifySession(database, live.rawId)).not.toBeNull();
    sessions.revokeSession(database, live.rawId);
    expect(sessions.verifySession(database, live.rawId)).toBeNull();
  });

  it('session cookie is HttpOnly, Secure, SameSite=Lax and path-scoped', () => {
    const header = sessions.sessionCookieHeader('raw-id-value');
    expect(header).toContain('HttpOnly');
    expect(header).toContain('Secure');
    expect(header).toContain('SameSite=Lax');
    expect(header).toContain('Path=/');
    expect(header).not.toContain('raw-secret-elsewhere');
  });

  it('strict userId format: rejects injection and direct concatenation inputs', () => {
    expect(userIds.isValidUserId('abcdef0123456789abcdef0123456789')).toBe(true);
    for (const evil of [
      'user; rm -rf /',
      '../../etc/passwd',
      'webmm-runtime-abc;evil',
      'ABCDEF0123456789ABCDEF0123456789', // uppercase rejected
      'short',
      'a'.repeat(65),
      '',
    ]) {
      expect(userIds.isValidUserId(evil)).toBe(false);
      let code = null;
      try { userIds.deriveResourceNames(evil); } catch (err) { code = err.code; }
      expect(code).toBe('INVALID_USER_ID');
    }
  });

  it('derives deterministic safe resource names (no raw userId in names)', () => {
    const id = 'a'.repeat(32);
    const first = userIds.deriveResourceNames(id);
    const second = userIds.deriveResourceNames(id);
    expect(first).toEqual(second);
    expect(first.containerName).not.toContain(id);
    expect(first.dataVolume).not.toContain(id);
    expect(first.networkName).not.toContain(id);
    const other = userIds.deriveResourceNames('b'.repeat(32));
    expect(other.containerName).not.toBe(first.containerName);
  });
});
