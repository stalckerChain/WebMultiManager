import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const cpDb = require('../../src/control-plane/db.js');
const users = require('../../src/control-plane/users.js');
const registry = require('../../src/control-plane/registry.js');
const { removeUserRuntime } = require('../../src/control-plane/runtime-remove.js');

let tmpDir;
let database;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-cp-'));
  process.env.WEBMM_CP_DB_PATH = path.join(tmpDir, 'cp.db');
  database = cpDb.initControlPlaneDb();
  users.ensureBootstrapAdmin(database, {
    WEBMM_BOOTSTRAP_ADMIN_LOGIN: 'admin',
    WEBMM_BOOTSTRAP_ADMIN_PASSWORD: 'supersecure-password-1',
  });
});

afterEach(() => {
  try { cpDb.closeControlPlaneDb(); } catch { /* ignore */ }
  delete process.env.WEBMM_CP_DB_PATH;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('trusted runtime removal with registry confirmation', () => {
  it('refuses without a registry row and never calls the provisioner', async () => {
    const alice = users.createUser(database, { login: 'alice', password: 'alice-secure-pw-01' });
    let called = 0;
    const provisionerCall = async () => { called += 1; return { state: 'absent' }; };
    await expect(removeUserRuntime({ database, provisionerCall, login: 'alice' }))
      .rejects.toMatchObject({ code: 'RUNTIME_NOT_FOUND' });
    expect(called).toBe(0);
    expect(registry.getEntry(database, alice.userId)).toBeNull();
  });

  it('rejects unknown login without touching Docker', async () => {
    let called = 0;
    const provisionerCall = async () => { called += 1; return { state: 'absent' }; };
    await expect(removeUserRuntime({ database, provisionerCall, login: 'ghost' }))
      .rejects.toMatchObject({ code: 'USER_NOT_FOUND' });
    expect(called).toBe(0);
  });

  it('removes exactly the registered user and records absent', async () => {
    const alice = users.createUser(database, { login: 'alice', password: 'alice-secure-pw-01' });
    const bob = users.createUser(database, { login: 'bob', password: 'bob-secure-pw-01' });
    registry.ensureRow(database, alice.userId);
    registry.setState(database, alice.userId, 'running');
    const seen = [];
    const provisionerCall = async (method, params) => {
      seen.push({ method, params });
      return { runtimeId: 'rt-x', state: 'absent' };
    };
    const out = await removeUserRuntime({ database, provisionerCall, login: 'alice' });
    expect(out).toMatchObject({ userId: alice.userId, state: 'absent' });
    // Provisioner received exactly one scoped call for alice — never bob.
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual({ method: 'removeRuntime', params: { userId: alice.userId } });
    expect(registry.getEntry(database, alice.userId).state).toBe('absent');
    expect(registry.getEntry(database, bob.userId)).toBeNull();
  });
});
