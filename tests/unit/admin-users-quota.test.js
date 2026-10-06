import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const cpDb = require('../../src/control-plane/db.js');
const users = require('../../src/control-plane/users.js');

let tmpDir;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-admin-quota-'));
  process.env.WEBMM_CP_DB_PATH = path.join(tmpDir, 'cp.db');
});

afterEach(() => {
  try { cpDb.closeControlPlaneDb(); } catch { /* ignore */ }
  delete process.env.WEBMM_CP_DB_PATH;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

function bootstrap() {
  const database = cpDb.initControlPlaneDb();
  users.ensureBootstrapAdmin(database, {
    WEBMM_BOOTSTRAP_ADMIN_LOGIN: 'admin',
    WEBMM_BOOTSTRAP_ADMIN_PASSWORD: 'supersecure-password-1',
  });
  return database;
}

describe('admin users quota (WMM-20261006-01)', () => {
  it('defaults user quota to 10, admin to unlimited (NULL)', () => {
    const database = bootstrap();
    const u = users.createUser(database, { login: 'alice', password: 'alice-secure-pw-01' });
    expect(u.maxProfiles).toBe(10);
    const a = users.createUser(database, { login: 'root2', password: 'root2-secure-pw-01', role: 'admin' });
    expect(a.maxProfiles).toBe(null);
  });

  it('rejects invalid quotas and NULL for non-admin', () => {
    const database = bootstrap();
    for (const bad of [0, -1, 1001, 1.5, 'many']) {
      let code = null;
      try { users.createUser(database, { login: `q${String(bad)}x`, password: 'alice-secure-pw-01', maxProfiles: bad }); } catch (err) { code = err.code; }
      expect(code).toBe('INVALID_MAX_PROFILES');
    }
    const u = users.createUser(database, { login: 'bob', password: 'bob-secure-pw-01' });
    let code = null;
    try { users.setMaxProfiles(database, { userId: u.userId, maxProfiles: null }); } catch (err) { code = err.code; }
    expect(code).toBe('INVALID_MAX_PROFILES');
  });

  it('backfills legacy rows without max_profiles to 10', () => {
    const database = bootstrap();
    database.prepare("INSERT INTO cp_users (user_id, login_norm, login_display, password_hash, role, max_profiles) VALUES ('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'legacy', 'legacy', 'x', 'user', NULL)").run();
    const { migrateControlPlaneTables } = require('../../src/control-plane/db.js');
    migrateControlPlaneTables(database);
    const row = users.getUserById(database, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    expect(users.publicUser(row).maxProfiles).toBe(10);
  });

  it('listUsers paginates and never exposes password hashes', () => {
    const database = bootstrap();
    users.createUser(database, { login: 'alice', password: 'alice-secure-pw-01' });
    users.createUser(database, { login: 'bob', password: 'bob-secure-pw-01' });
    const page = users.listUsers(database, { limit: 2, offset: 0 });
    expect(page.total).toBe(3);
    expect(page.users).toHaveLength(2);
    for (const u of page.users) {
      expect(u).not.toHaveProperty('password_hash');
      expect(u).not.toHaveProperty('passwordHash');
      expect(u).toHaveProperty('maxProfiles');
    }
  });

  it('setDisplayName/setPassword/enable round-trip', () => {
    const database = bootstrap();
    const u = users.createUser(database, { login: 'alice', password: 'alice-secure-pw-01' });
    const renamed = users.setDisplayName(database, { userId: u.userId, loginDisplay: ' Alice Cooper ' });
    expect(renamed.login).toBe('Alice Cooper');
    let code = null;
    try { users.setDisplayName(database, { userId: u.userId, loginDisplay: '  ' }); } catch (err) { code = err.code; }
    expect(code).toBe('INVALID_DISPLAY_NAME');
    const pw = users.setPassword(database, { userId: u.userId, password: 'brand-new-secure-02' });
    expect(pw.userId).toBe(u.userId);
    const { verifyPassword } = require('../../src/control-plane/password.js');
    const row = database.prepare('SELECT password_hash FROM cp_users WHERE user_id = ?').get(u.userId);
    expect(verifyPassword('brand-new-secure-02', row.password_hash)).toBe(true);
    users.disableUser(database, { login: 'alice' });
    expect(users.getUserById(database, u.userId).disabled_at).toBeTruthy();
    const enabled = users.enableUser(database, { userId: u.userId });
    expect(enabled.disabledAt).toBe(null);
  });

  it('setMaxProfiles allows admin NULL, clamps range', () => {
    const database = bootstrap();
    const admin = users.createUser(database, { login: 'boss', password: 'boss-secure-pw-01', role: 'admin' });
    const unlim = users.setMaxProfiles(database, { userId: admin.userId, maxProfiles: null });
    expect(unlim.maxProfiles).toBe(null);
    const u = users.createUser(database, { login: 'carol', password: 'carol-secure-pw-01' });
    const capped = users.setMaxProfiles(database, { userId: u.userId, maxProfiles: 25 });
    expect(capped.maxProfiles).toBe(25);
  });
});
