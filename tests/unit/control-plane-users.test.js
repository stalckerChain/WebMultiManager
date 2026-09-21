import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const cpDb = require('../../src/control-plane/db.js');
const users = require('../../src/control-plane/users.js');

let tmpDir;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-cp-'));
  process.env.WEBMM_CP_DB_PATH = path.join(tmpDir, 'cp.db');
});

afterEach(() => {
  try { cpDb.closeControlPlaneDb(); } catch { /* ignore */ }
  delete process.env.WEBMM_CP_DB_PATH;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('control-plane users and bootstrap', () => {
  it('fails closed on empty DB without bootstrap env', () => {
    const database = cpDb.initControlPlaneDb();
    expect(() => users.ensureBootstrapAdmin(database, {})).toThrowError(/fails closed|BOOTSTRAP_CONFIG_MISSING/);
  });

  it('fails closed on unsafe bootstrap password', () => {
    const database = cpDb.initControlPlaneDb();
    let code = null;
    try {
      users.ensureBootstrapAdmin(database, {
        WEBMM_BOOTSTRAP_ADMIN_LOGIN: 'admin',
        WEBMM_BOOTSTRAP_ADMIN_PASSWORD: 'short',
      });
    } catch (err) { code = err.code; }
    expect(code).toBe('UNSAFE_PASSWORD');
  });

  it('creates exactly one bootstrap admin and never resets it', () => {
    const database = cpDb.initControlPlaneDb();
    const first = users.ensureBootstrapAdmin(database, {
      WEBMM_BOOTSTRAP_ADMIN_LOGIN: 'Admin',
      WEBMM_BOOTSTRAP_ADMIN_PASSWORD: 'supersecure-password-1',
    });
    expect(first.created).toBe(true);
    expect(first.user.role).toBe('admin');
    expect(first.user.login).toBe('Admin');
    // Password hash stored, never plaintext.
    const row = database.prepare('SELECT password_hash FROM cp_users WHERE user_id = ?').get(first.user.userId);
    expect(row.password_hash).not.toContain('supersecure-password-1');

    const second = users.ensureBootstrapAdmin(database, {
      WEBMM_BOOTSTRAP_ADMIN_LOGIN: 'Admin',
      WEBMM_BOOTSTRAP_ADMIN_PASSWORD: 'another-password-22',
    });
    expect(second.created).toBe(false);
    // Existing password still verifies with the ORIGINAL password only.
    const { verifyPassword } = require('../../src/control-plane/password.js');
    const current = database.prepare('SELECT password_hash FROM cp_users WHERE user_id = ?').get(first.user.userId);
    expect(verifyPassword('supersecure-password-1', current.password_hash)).toBe(true);
    expect(verifyPassword('another-password-22', current.password_hash)).toBe(false);
  });

  it('normalizes login uniqueness and validates roles', () => {
    const database = cpDb.initControlPlaneDb();
    users.ensureBootstrapAdmin(database, {
      WEBMM_BOOTSTRAP_ADMIN_LOGIN: 'admin',
      WEBMM_BOOTSTRAP_ADMIN_PASSWORD: 'supersecure-password-1',
    });
    users.createUser(database, { login: 'Alice', password: 'alice-secure-pw-01' });
    let conflict = null;
    try { users.createUser(database, { login: ' alice ', password: 'alice-secure-pw-02' }); } catch (err) { conflict = err.code; }
    expect(conflict).toBe('LOGIN_CONFLICT');
    let role = null;
    try { users.createUser(database, { login: 'bob', password: 'bob-secure-pw-01', role: 'superuser' }); } catch (err) { role = err.code; }
    expect(role).toBe('INVALID_ROLE');
  });

  it('disable revokes sessions and never deletes runtime rows implicitly', () => {
    const database = cpDb.initControlPlaneDb();
    users.ensureBootstrapAdmin(database, {
      WEBMM_BOOTSTRAP_ADMIN_LOGIN: 'admin',
      WEBMM_BOOTSTRAP_ADMIN_PASSWORD: 'supersecure-password-1',
    });
    const created = users.createUser(database, { login: 'carol', password: 'carol-secure-pw-01' });
    const sessions = require('../../src/control-plane/sessions.js');
    sessions.createSession(database, { userId: created.userId });
    const registry = require('../../src/control-plane/registry.js');
    registry.ensureRow(database, created.userId);
    users.disableUser(database, { login: 'carol' });
    const remaining = database.prepare('SELECT COUNT(*) AS c FROM cp_sessions WHERE user_id = ? AND revoked_at IS NULL').get(created.userId).c;
    expect(remaining).toBe(0);
    // Runtime registry row is preserved (no automatic runtime deletion).
    expect(registry.getEntry(database, created.userId)).not.toBeNull();
  });
});
