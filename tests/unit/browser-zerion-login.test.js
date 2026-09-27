import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import express from 'express';
import request from 'supertest';

const { initDatabase, getDatabase } = require('../../src/db');
initDatabase();

vi.mock('../../src/api/extensions', () => ({
  getExtensionsDir: vi.fn(() => '/tmp/extensions'),
  resolveRuntimeId: vi.fn(async () => null),
}));

vi.mock('../../src/cdp/client', () => ({
  getActiveSession: vi.fn(async () => null),
  createSession: vi.fn(async () => ({ send: vi.fn(async () => {}), close: vi.fn() })),
}));

vi.mock('../../src/core/profile-path', () => ({
  getBrowserDataDir: vi.fn(() => '/tmp/profile'),
}));

vi.mock('../../src/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  createProfileLogger: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })),
}));

// Import runtime-provider (real, NOT mocked) and set up registry
const { getRuntime } = require('../../src/runtime-provider');

describe('POST /api/browser/:id/zerion-login — negative branches (HTTP)', () => {
  let router;

  beforeAll(() => {
    // Setup DB and runtime state
    const db = getDatabase();
    db.prepare("INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES ('stAuto0_path', ?, CURRENT_TIMESTAMP)").run(process.cwd());
    db.prepare("INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES ('python_path', ?, CURRENT_TIMESTAMP)").run(process.platform === 'win32' ? 'cmd.exe' : 'echo');
    db.prepare(
      `INSERT OR REPLACE INTO profiles (id, name, number, fingerprint_seed, platform, user_agent, screen_resolution, hardware_cores, hardware_memory, status, extensions, wallet_password, created_at)
       VALUES ('z1', 'ZerionTest', 1, 'seed1', 'windows', 'test-ua', '1920x1080', 8, 16, 'running', '[]', NULL, CURRENT_TIMESTAMP)`
    ).run();

    // Register a running instance with CDP endpoint in the runtime
    const registry = getRuntime().getRegistry();
    const instId = registry.createInstance('z1', { ownerType: 'manual' });
    registry.updateState(instId, 'running', { cdpEndpoint: 'http://127.0.0.1:9222' });

    // Import router AFTER setting up runtime and DB
    router = require('../../src/api/browser');
  });

  afterAll(() => {
    try { getDatabase().close(); } catch {}
  });

  function makeApp() {
    const app = express();
    app.use(express.json());
    app.use('/api/browser', router);
    app.use((err, req, res, next) => {
      if (err && err.status) {
        return res.status(err.status).json({ message: err.message, code: err.code });
      }
      console.log('UNEXPECTED ERROR:', err.message);
      return res.status(500).json({ message: String(err.message) });
    });
    return app;
  }

  it('returns 400 when wallet_password is not set', async () => {
    const db = getDatabase();
    db.prepare("UPDATE profiles SET wallet_password = NULL, extensions = '[]' WHERE id = 'z1'").run();
    const res = await request(makeApp()).post('/api/browser/z1/zerion-login').send({});
    console.log('T1:', res.status, res.body);
    expect(res.status).toBe(400);
    expect(res.body.message).toContain('wallet_password');
  });

  it('returns 400 when no Zerion extension folder found', async () => {
    const db = getDatabase();
    db.prepare("UPDATE profiles SET wallet_password = 'secret', extensions = '[]' WHERE id = 'z1'").run();
    const res = await request(makeApp()).post('/api/browser/z1/zerion-login').send({});
    console.log('T2:', res.status, res.body);
    expect(res.status).toBe(400);
    expect(res.body.message).toContain('Zerion');
  });

  it('returns 400 when resolveRuntimeId fails', async () => {
    const db = getDatabase();
    db.prepare("UPDATE profiles SET wallet_password = 'secret', extensions = '[\"zerion\"]' WHERE id = 'z1'").run();
    const res = await request(makeApp()).post('/api/browser/z1/zerion-login').send({});
    console.log('T3:', res.status, res.body);
    expect(res.status).toBe(400);
    expect(res.body.message).toContain('расширение Zerion');
  });
});
