import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import crypto from 'crypto';

const TEST_TOKEN = crypto.randomBytes(16).toString('hex');
const PORT = 3999;

let server;
let db;

function request(method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port: PORT,
      path,
      method,
      headers: {
        'Authorization': `Bearer ${TEST_TOKEN}`,
        'Content-Type': 'application/json',
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
      },
    }, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(body) });
        } catch {
          resolve({ status: res.statusCode, body });
        }
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function rawRequest(path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: PORT,
      path,
      method: 'GET',
      headers,
    }, (res) => {
      let body = '';
      res.on('data', c => body += c);
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

beforeAll(async () => {
  const { setToken } = require('../../src/api/auth');
  const { initDatabase } = require('../../src/db');
  const { app } = require('../../src/core/app');

  // WMM-20260926-02: disposable proxy-encryption key for the v1 runtime
  // CRUD below (never a real credential).
  if (!process.env.WEBMM_DATA_ENCRYPTION_KEY) {
    process.env.WEBMM_DATA_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
  }
  setToken(TEST_TOKEN);
  db = initDatabase();

  db.prepare("INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES ('stAuto0_path', ?, CURRENT_TIMESTAMP)").run(process.cwd());
  db.prepare("INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES ('python_path', ?, CURRENT_TIMESTAMP)").run(process.platform === 'win32' ? 'cmd.exe' : 'echo');

  await new Promise(resolve => { server = app.listen(PORT, '127.0.0.1', resolve); });
});

afterAll(async () => {
  await new Promise(resolve => server.close(resolve));
  db.close();
});

describe('Health Check', () => {
  it('GET /health returns ok', async () => {
    const res = await request('GET', '/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });
});

describe('Authentication', () => {
  it('rejects request without token', async () => {
    const res = await rawRequest('/health');
    expect(res.status).toBe(401);
  });

  it('rejects wrong token', async () => {
    const res = await rawRequest('/health', { 'Authorization': 'Bearer wrong-token' });
    expect(res.status).toBe(401);
  });
});

describe('Profiles', () => {
  let createdProfileId;

  it('POST /api/profiles creates profile with legacy fields', async () => {
    const res = await request('POST', '/api/profiles', {
      name: 'Test Profile',
      platform: 'windows',
      timezone: 'Europe/Berlin',
      tags: ['test'],
      notes: 'Automated test',
    });
    expect(res.status).toBe(201);
    expect(res.body.id).toBeTruthy();
    expect(res.body.name).toBe('Test Profile');
    expect(res.body.platform).toBe('windows');
    expect(res.body.status).toBe('stopped');
    expect(res.body.fingerprint_seed).toBeTruthy();
    expect(res.body.user_agent).toBeTruthy();
    createdProfileId = res.body.id;
  });

  it('POST /api/profiles creates profile with new fields', async () => {
    const res = await request('POST', '/api/profiles', {
      name: 'Full Profile',
      platform: 'macos',
      timezone: 'Europe/Berlin',
      email: 'user@example.com',
      email_password: 'secret123',
      twitter_username: 'tw_user',
      twitter_password: 'tw_pass',
      twitter_auth_token: 'tw_token',
      twitter_email: 'tw@example.com',
      discord_username: 'dc_user',
      discord_password: 'dc_pass',
      discord_token: 'dc_token',
      discord_email: 'dc@example.com',
      wallet_evm_address: '0x1234567890abcdef1234567890abcdef12345678',
      wallet_sol_address: 'AbCdEfGhIjKlMnOpQrStUvWxYz1234567890abcd',
      wallet_password: 'wallet_pass',
    });
    expect(res.status).toBe(201);
    expect(res.body.timezone).toBe('Europe/Berlin');
    expect(res.body.email).toBe('user@example.com');
    expect(res.body.email_password).toBe('secret123');
    expect(res.body.email_password).not.toMatch(/^aes-256-gcm:/);
    expect(res.body.twitter_username).toBe('tw_user');
    expect(res.body.twitter_password).toBe('tw_pass');
    expect(res.body.twitter_auth_token).toBe('tw_token');
    expect(res.body.twitter_email).toBe('tw@example.com');
    expect(res.body.discord_username).toBe('dc_user');
    expect(res.body.discord_password).toBe('dc_pass');
    expect(res.body.discord_token).toBe('dc_token');
    expect(res.body.discord_email).toBe('dc@example.com');
    expect(res.body.wallet_evm_address).toBe('0x1234567890abcdef1234567890abcdef12345678');
    expect(res.body.wallet_sol_address).toBe('AbCdEfGhIjKlMnOpQrStUvWxYz1234567890abcd');
    expect(res.body.wallet_password).toBe('wallet_pass');
    expect(res.body.wallet_password).not.toMatch(/^aes-256-gcm:/);

    await request('DELETE', `/api/profiles/${res.body.id}`);
  });

  it('POST /api/profiles returns 400 without platform', async () => {
    const res = await request('POST', '/api/profiles', { name: 'Bad' });
    expect(res.status).toBe(400);
  });

  it('POST /api/profiles returns 400 without timezone', async () => {
    const res = await request('POST', '/api/profiles', {
      name: 'No TZ',
      platform: 'windows',
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBeTruthy();
  });

  it('POST /api/profiles returns 400 with empty timezone', async () => {
    const res = await request('POST', '/api/profiles', {
      name: 'Empty TZ',
      platform: 'windows',
      timezone: '',
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBeTruthy();
  });

  it('POST /api/profiles returns 400 with invalid platform', async () => {
    const res = await request('POST', '/api/profiles', {
      name: 'Bad Platform',
      platform: 'android',
      timezone: 'UTC',
    });
    expect(res.status).toBe(400);
  });

  it('POST /api/profiles returns 400 without name', async () => {
    const res = await request('POST', '/api/profiles', {
      platform: 'windows',
      timezone: 'UTC',
    });
    expect(res.status).toBe(400);
  });

  it('POST /api/profiles creates profile with one-click style data', async () => {
    const res = await request('POST', '/api/profiles', {
      name: `Profile ${Date.now()}`,
      platform: 'windows',
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    });
    expect(res.status).toBe(201);
    expect(res.body.id).toBeTruthy();
    expect(res.body.timezone).toBeTruthy();
    await request('DELETE', `/api/profiles/${res.body.id}`);
  });

  it('GET /api/profiles returns list', async () => {
    const res = await request('GET', '/api/profiles');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.length).toBeGreaterThanOrEqual(1);
  });

  it('GET /api/profiles/:id returns profile with new fields', async () => {
    const res = await request('GET', `/api/profiles/${createdProfileId}`);
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(createdProfileId);
    expect(res.body.name).toBe('Test Profile');
    expect(res.body).toHaveProperty('timezone');
    expect(res.body).toHaveProperty('email');
    expect(res.body).toHaveProperty('twitter_username');
    expect(res.body).toHaveProperty('discord_username');
    expect(res.body).toHaveProperty('wallet_evm_address');
  });

  it('GET /api/profiles/:id returns 404 for unknown', async () => {
    const res = await request('GET', '/api/profiles/nonexistent');
    expect(res.status).toBe(404);
  });

  it('PUT /api/profiles/:id updates profile', async () => {
    const res = await request('PUT', `/api/profiles/${createdProfileId}`, {
      name: 'Updated Profile',
      tags: ['updated'],
    });
    expect(res.status).toBe(200);
    expect(res.body.name).toBe('Updated Profile');
  });

  it('PUT /api/profiles/:id updates new fields', async () => {
    const res = await request('PUT', `/api/profiles/${createdProfileId}`, {
      timezone: 'America/New_York',
      email: 'new@example.com',
      email_password: 'new-secret-pw',
      twitter_username: 'new_tw',
      wallet_evm_address: '0xabcdef1234567890abcdef1234567890abcdef12',
    });
    expect(res.status).toBe(200);
    expect(res.body.timezone).toBe('America/New_York');
    expect(res.body.email).toBe('new@example.com');
    expect(res.body.email_password).toBe('new-secret-pw');
    expect(res.body.email_password).not.toMatch(/^aes-256-gcm:/);
    expect(res.body.twitter_username).toBe('new_tw');
    expect(res.body.wallet_evm_address).toBe('0xabcdef1234567890abcdef1234567890abcdef12');
  });

  it('PUT /api/profiles/:id clears fields with null', async () => {
    const res = await request('PUT', `/api/profiles/${createdProfileId}`, {
      email: null,
      twitter_username: null,
      wallet_password: null,
    });
    expect(res.status).toBe(200);
    expect(res.body.email).toBeNull();
    expect(res.body.twitter_username).toBeNull();
    expect(res.body.wallet_password).toBeNull();
  });

  it('POST /api/profiles/:id/regenerate changes fingerprint', async () => {
    const before = await request('GET', `/api/profiles/${createdProfileId}`);
    const res = await request('POST', `/api/profiles/${createdProfileId}/regenerate`);
    expect(res.status).toBe(200);
    expect(res.body.fingerprint_seed).not.toBe(before.body.fingerprint_seed);
  });
});

describe('Profiles - fingerprint persistence', () => {
  let profileId;

  afterAll(async () => {
    await request('DELETE', `/api/profiles/${profileId}`).catch(() => {});
  });

  it('POST /api/profiles creates profile with initial fingerprint', async () => {
    const res = await request('POST', '/api/profiles', {
      name: 'FP Persist Profile',
      platform: 'windows',
      timezone: 'Europe/Berlin',
    });
    expect(res.status).toBe(201);
    expect(res.body.fingerprint_seed).toBeTruthy();
    profileId = res.body.id;
  });

  it('POST /api/fingerprint/generate returns a full fingerprint for the platform', async () => {
    const res = await request('POST', '/api/fingerprint/generate', { platform: 'windows' });
    expect(res.status).toBe(200);
    expect(res.body.fingerprint_seed).toBeTruthy();
    expect(res.body.user_agent).toBeTruthy();
    expect(res.body.screen_resolution).toMatch(/^\d+x\d+$/);
    expect(res.body.hardware_cores).toBeGreaterThan(0);
    expect(res.body.hardware_memory).toBeGreaterThan(0);
    expect(res.body.platform).toBe('windows');
  });

  it('PUT /api/profiles/:id saves a generated fingerprint and persists it after GET', async () => {
    const gen = await request('POST', '/api/fingerprint/generate', { platform: 'windows' });
    const fp = gen.body;

    const res = await request('PUT', `/api/profiles/${profileId}`, {
      platform: 'windows',
      fingerprint_seed: fp.fingerprint_seed,
      user_agent: fp.user_agent,
      screen_resolution: fp.screen_resolution,
      hardware_cores: fp.hardware_cores,
      hardware_memory: fp.hardware_memory,
      fingerprint_platform: 'windows',
    });
    expect(res.status).toBe(200);
    expect(res.body.fingerprint_seed).toBe(fp.fingerprint_seed);
    expect(res.body.user_agent).toBe(fp.user_agent);
    expect(res.body.hardware_cores).toBe(fp.hardware_cores);
    expect(res.body.hardware_memory).toBe(fp.hardware_memory);

    const again = await request('GET', `/api/profiles/${profileId}`);
    expect(again.status).toBe(200);
    expect(again.body.fingerprint_seed).toBe(fp.fingerprint_seed);
    expect(again.body.user_agent).toBe(fp.user_agent);
  });

  it('does not generate a second seed when a set is provided despite a platform change', async () => {
    const gen = await request('POST', '/api/fingerprint/generate', { platform: 'linux' });
    const fp = gen.body;

    const res = await request('PUT', `/api/profiles/${profileId}`, {
      platform: 'linux',
      fingerprint_seed: fp.fingerprint_seed,
      user_agent: fp.user_agent,
      screen_resolution: fp.screen_resolution,
      hardware_cores: fp.hardware_cores,
      hardware_memory: fp.hardware_memory,
      fingerprint_platform: 'linux',
    });
    expect(res.status).toBe(200);
    expect(res.body.platform).toBe('linux');
    expect(res.body.fingerprint_seed).toBe(fp.fingerprint_seed);
    expect(res.body.user_agent).toBe(fp.user_agent);
  });

  it('auto-generates a new fingerprint on platform change without a provided set', async () => {
    const before = await request('GET', `/api/profiles/${profileId}`);

    const res = await request('PUT', `/api/profiles/${profileId}`, { platform: 'macos' });
    expect(res.status).toBe(200);
    expect(res.body.platform).toBe('macos');
    expect(res.body.fingerprint_seed).not.toBe(before.body.fingerprint_seed);
    expect(res.body.user_agent).toContain('Macintosh');
  });

  it('keeps the fingerprint after editing unrelated fields', async () => {
    const before = await request('GET', `/api/profiles/${profileId}`);

    const res = await request('PUT', `/api/profiles/${profileId}`, {
      name: 'FP Renamed',
      tags: ['keep'],
      notes: 'notes',
    });
    expect(res.status).toBe(200);
    expect(res.body.name).toBe('FP Renamed');
    expect(res.body.fingerprint_seed).toBe(before.body.fingerprint_seed);
    expect(res.body.user_agent).toBe(before.body.user_agent);
    expect(res.body.hardware_cores).toBe(before.body.hardware_cores);
    expect(res.body.hardware_memory).toBe(before.body.hardware_memory);
  });
});

describe('Profiles Batch', () => {
  let batchIds = [];

  afterAll(async () => {
    for (const id of batchIds) {
      await request('DELETE', `/api/profiles/${id}`).catch(() => {});
    }
  });

  it('POST /api/profiles/batch creates multiple profiles', async () => {
    const res = await request('POST', '/api/profiles/batch', {
      accounts: [
        { name: 'Batch Alpha', platform: 'windows' },
        { name: 'Batch Beta', platform: 'macos' },
        { name: 'Batch Gamma', platform: 'linux' },
      ],
    });
    expect(res.status).toBe(201);
    expect(res.body.length).toBe(3);
    expect(res.body[0].name).toBe('Batch Alpha');
    expect(res.body[0].platform).toBe('windows');
    expect(res.body[0].fingerprint_seed).toBeTruthy();
    expect(res.body[1].name).toBe('Batch Beta');
    expect(res.body[1].platform).toBe('macos');
    expect(res.body[2].name).toBe('Batch Gamma');
    expect(res.body[2].platform).toBe('linux');
    batchIds = res.body.map(p => p.id);
  });

  it('POST /api/profiles/batch returns 400 for empty accounts', async () => {
    const res = await request('POST', '/api/profiles/batch', { accounts: [] });
    expect(res.status).toBe(400);
  });

  it('POST /api/profiles/batch returns 400 for missing fields', async () => {
    const res = await request('POST', '/api/profiles/batch', {
      accounts: [{ name: 'No Platform' }],
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Ошибка валидации');
    expect(res.body.details).toBeDefined();
    expect(res.body.details.length).toBeGreaterThan(0);
  });

  it('POST /api/profiles/batch returns 400 when accounts is missing', async () => {
    const res = await request('POST', '/api/profiles/batch', {});
    expect(res.status).toBe(400);
  });

  it('POST /api/profiles/batch creates profiles with platform-specific fingerprints', async () => {
    const res = await request('POST', '/api/profiles/batch', {
      accounts: [
        { name: 'Fingerprint Test 1', platform: 'windows' },
      ],
    });
    expect(res.status).toBe(201);
    expect(res.body[0].fingerprint_seed).toBeTruthy();
    expect(res.body[0].platform).toBe('windows');
    expect(['windows', 'macos', 'linux']).toContain(res.body[0].platform);

    const id = res.body[0].id;
    await request('DELETE', `/api/profiles/${id}`).catch(() => {});
  });
});

describe('Proxies (runtime-private v1 CRUD, WMM-20260926-02)', () => {
  let createdProxyId;

  it('POST /api/proxies creates proxy with encrypted credentials and safe DTO', async () => {
    const res = await request('POST', '/api/proxies', {
      type: 'socks5',
      host: 'proxy.example.com',
      port: 1080,
      username: 'user',
      password: 'pass',
    });
    expect(res.status).toBe(201);
    expect(res.body.id).toBeTruthy();
    expect(res.body.host).toBe('proxy.example.com');
    expect(res.body.port).toBe(1080);
    expect(res.body.has_auth).toBe(true);
    expect(res.body.username).toBeUndefined();
    expect(res.body.password).toBeUndefined();
    expect(res.body.username_enc).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain('pass');
    createdProxyId = res.body.id;
    const row = db.prepare('SELECT username, password, username_enc, password_enc FROM proxies WHERE id = ?').get(createdProxyId);
    expect(row.username).toBeNull();
    expect(row.password).toBeNull();
    expect(row.username_enc).toBeTruthy();
    expect(row.password_enc).toBeTruthy();
  });

  it('legacy check/import/distribution/timezone routes are not exposed', async () => {
    expect((await request('POST', '/api/proxies/import', { text: 'http://h:8080' })).status).toBe(404);
    expect((await request('POST', `/api/proxies/${createdProxyId}/check`)).status).toBe(404);
    expect((await request('POST', '/api/proxies/distribute', {})).status).toBe(404);
    expect((await request('GET', `/api/proxies/${createdProxyId}/timezone`)).status).toBe(404);
  });

  it('GET /api/proxies returns safe list', async () => {
    const res = await request('GET', '/api/proxies');
    expect(res.status).toBe(200);
    expect(res.body.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(res.body)).not.toContain('pass');
  });

  it('PUT /api/proxies/:id updates proxy without leaking credentials', async () => {
    const res = await request('PUT', `/api/proxies/${createdProxyId}`, {
      host: 'proxy.example.com',
      port: 1080,
      username: 'new-user',
      password: 'new-pass',
    });
    expect(res.status).toBe(200);
    expect(res.body.host).toBe('proxy.example.com');
    expect(res.body.has_auth).toBe(true);
    expect(res.body.username).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain('new-pass');
  });

  it('POST /api/proxies lowercases host and rejects padded host', async () => {
    const suffix = Date.now();
    const res = await request('POST', '/api/proxies', {
      type: 'http',
      host: `Case-Host-${suffix}.COM`,
      port: 9090,
    });
    expect(res.status).toBe(201);
    expect(res.body.host).toBe(`case-host-${suffix}.com`);
    const padded = await request('POST', '/api/proxies', {
      type: 'http',
      host: `  Case-Host-${suffix}.COM  `,
      port: 9090,
    });
    expect(padded.status).toBe(400);
    await request('DELETE', `/api/proxies/${res.body.id}`).catch(() => {});
  });

  it('POST /api/proxies rejects duplicate by normalized host:port with 409', async () => {
    const suffix = Date.now();
    const first = await request('POST', '/api/proxies', {
      type: 'http',
      host: `dup-host-${suffix}.com`,
      port: 7070,
    });
    expect(first.status).toBe(201);

    const res = await request('POST', '/api/proxies', {
      type: 'socks5',
      host: `DUP-HOST-${suffix}.COM`,
      port: 7070,
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('PROXY_DUPLICATE');

    await request('DELETE', `/api/proxies/${first.body.id}`).catch(() => {});
  });

  it('PUT /api/proxies/:id rejects conflict with another record (409) and keeps the record unchanged', async () => {
    const suffix = Date.now();
    const a = await request('POST', '/api/proxies', {
      type: 'http',
      host: `conflict-a-${suffix}.com`,
      port: 8080,
    });
    const b = await request('POST', '/api/proxies', {
      type: 'http',
      host: `conflict-b-${suffix}.com`,
      port: 8080,
    });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);

    const res = await request('PUT', `/api/proxies/${b.body.id}`, {
      host: `conflict-a-${suffix}.com`,
      port: 8080,
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('PROXY_DUPLICATE');

    const after = await request('GET', `/api/proxies/${b.body.id}`);
    expect(after.status).toBe(200);
    expect(after.body.host).toBe(`conflict-b-${suffix}.com`);
    expect(after.body.port).toBe(8080);

    await request('DELETE', `/api/proxies/${a.body.id}`).catch(() => {});
    await request('DELETE', `/api/proxies/${b.body.id}`).catch(() => {});
  });

  it('DELETE /api/proxies/:id cleans up test proxy', async () => {
    await request('DELETE', `/api/proxies/${createdProxyId}`).catch(() => {});
  });
});

describe('Cookies', () => {
  let profileId;

  beforeAll(async () => {
    const res = await request('POST', '/api/profiles', {
      name: 'Cookie Test Profile',
      platform: 'windows',
      timezone: 'Europe/Berlin',
    });
    profileId = res.body.id;
  });

  afterAll(async () => {
    await request('DELETE', `/api/profiles/${profileId}`);
  });

  it('POST /api/cookies/:profileId/import imports cookies', async () => {
    const res = await request('POST', `/api/cookies/${profileId}/import`, {
      format: 'json',
      content: JSON.stringify([
        { name: 'session', value: 'abc123', domain: '.example.com' },
        { name: 'token', value: 'xyz', domain: '.test.com' },
      ]),
    });
    expect(res.status).toBe(200);
    expect(res.body.count).toBe(2);
  });

  it('GET /api/cookies/:profileId returns cookies', async () => {
    const res = await request('GET', `/api/cookies/${profileId}`);
    expect(res.status).toBe(200);
    expect(res.body.length).toBe(2);
  });

  it('GET /api/cookies/:profileId/export?format=netscape returns text', async () => {
    const res = await rawRequest(
      `/api/cookies/${profileId}/export?format=netscape`,
      { 'Authorization': `Bearer ${TEST_TOKEN}` }
    );
    expect(res.status).toBe(200);
    expect(res.body).toContain('.example.com');
    expect(res.body).toContain('session');
    expect(res.body).toContain('\t');
  });

  it.skip('GET /api/cookies/:profileId/export uses Network.getAllCookies for a running profile', async () => {
    const browserApi = require('../../src/api/browser');
    const cookieInject = require('../../src/cookie/inject');

    const calls = [];
    const fakeWs = { close: () => {} };
    const fakeCdp = {
      discoverWsUrl: async () => 'ws://127.0.0.1:9123/devtools/browser',
      connect: async () => fakeWs,
      call: async (ws, method) => {
        calls.push(method);
        if (method === 'Network.getAllCookies') {
          return { cookies: [
            { name: 'cdp_session', value: 'cdp_val', domain: '.cdp.example.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'None', priority: 'Medium' },
          ] };
        }
        return {};
      },
    };

    db.prepare('UPDATE profiles SET status = ? WHERE id = ?').run('running', profileId);
    browserApi.setCdpPortForTesting(profileId, 9123);
    cookieInject.setCdpClientForTesting(fakeCdp);

    try {
      const res = await request('GET', `/api/cookies/${profileId}/export?format=json`);
      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(1);
      expect(res.body[0].name).toBe('cdp_session');
      expect(res.body[0].value).toBe('cdp_val');
      expect(res.body[0].same_site).toBe('None');
      expect(res.body[0].priority).toBe('Medium');

      expect(calls).toContain('Network.getAllCookies');
      expect(calls).not.toContain('Network.getCookies');
    } finally {
      cookieInject.setCdpClientForTesting(null);
      browserApi.setCdpPortForTesting(profileId, null);
      db.prepare('UPDATE profiles SET status = ? WHERE id = ?').run('stopped', profileId);
    }
  });

  it('GET /api/cookies/:profileId/export returns only queue records for a stopped profile', async () => {
    const res = await request('GET', `/api/cookies/${profileId}/export?format=json`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    // Не применённые импортированные cookies остаются в очереди.
    expect(res.body).toHaveLength(2);
  });

  it('DELETE /api/cookies/:profileId clears cookies', async () => {
    const res = await request('DELETE', `/api/cookies/${profileId}`);
    expect(res.status).toBe(204);
    const check = await request('GET', `/api/cookies/${profileId}`);
    expect(check.body.length).toBe(0);
  });

  it('GET /api/cookies/:profileId/export returns [] for an empty queue', async () => {
    const res = await request('GET', `/api/cookies/${profileId}/export?format=json`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });
});

describe('Browser', () => {
  let profileId;

  beforeAll(async () => {
    const res = await request('POST', '/api/profiles', {
      name: 'Browser Test Profile',
      platform: 'windows',
      timezone: 'Europe/Berlin',
    });
    profileId = res.body.id;
  });

  afterAll(async () => {
    await request('DELETE', `/api/profiles/${profileId}`);
  });

  it('GET /api/browser/:id/status returns status', async () => {
    const res = await request('GET', `/api/browser/${profileId}/status`);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('stopped');
  });

  it('POST /api/browser/:id/clean works when stopped', async () => {
    const res = await request('POST', `/api/browser/${profileId}/clean`);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('cleaned');
  });

  it('POST /api/browser/:id/stop returns 409 when already stopped', async () => {
    const res = await request('POST', `/api/browser/${profileId}/stop`);
    expect(res.status).toBe(409);
  });

  it('POST /api/browser/:id/type returns 404 for unknown profile', async () => {
    const res = await request('POST', '/api/browser/unknown-id/type', { text: 'hello' });
    expect(res.status).toBe(404);
  });

  it('POST /api/browser/:id/type returns 409 when profile not running', async () => {
    const res = await request('POST', `/api/browser/${profileId}/type`, { text: 'hello' });
    expect(res.status).toBe(409);
  });

  it('POST /api/browser/:id/type returns 400 for empty text', async () => {
    const res = await request('POST', `/api/browser/${profileId}/type`, { text: '' });
    expect(res.status).toBe(400);
  });

  it('POST /api/browser/:id/type returns 400 for missing text', async () => {
    const res = await request('POST', `/api/browser/${profileId}/type`, {});
    expect(res.status).toBe(400);
  });
});


describe('Cleanup', () => {
  it('DELETE /api/profiles/:id deletes profile', async () => {
    const create = await request('POST', '/api/profiles', {
      name: 'To Delete',
      platform: 'linux',
      timezone: 'Asia/Tokyo',
    });
    const id = create.body.id;

    const res = await request('DELETE', `/api/profiles/${id}`);
    expect(res.status).toBe(204);

    const check = await request('GET', `/api/profiles/${id}`);
    expect(check.status).toBe(404);
  });

  it('DELETE /api/profiles/:id returns 404 for unknown', async () => {
    const res = await request('DELETE', '/api/profiles/nonexistent');
    expect(res.status).toBe(404);
  });
});

describe('Desktop subsystems removed', () => {
  it('GET /api/multi-control/status returns 404', async () => {
    const res = await request('GET', '/api/multi-control/status');
    expect(res.status).toBe(404);
  });

  it('POST /api/multi-control/start returns 404', async () => {
    const res = await request('POST', '/api/multi-control/start', { masterId: 'x' });
    expect(res.status).toBe(404);
  });

  it('POST /api/multi-control/stop returns 404', async () => {
    const res = await request('POST', '/api/multi-control/stop');
    expect(res.status).toBe(404);
  });

  it('POST /api/multi-control/slave/add returns 404', async () => {
    const res = await request('POST', '/api/multi-control/slave/add', { profileId: 'x' });
    expect(res.status).toBe(404);
  });

  it('POST /api/multi-control/slave/remove returns 404', async () => {
    const res = await request('POST', '/api/multi-control/slave/remove', { profileId: 'x' });
    expect(res.status).toBe(404);
  });

  it('POST /api/multi-control/os-keyboard returns 404', async () => {
    const res = await request('POST', '/api/multi-control/os-keyboard', { type: 'keyDown', key: 'a' });
    expect(res.status).toBe(404);
  });

  it('POST /api/multi-control/focus-windows returns 404', async () => {
    const res = await request('POST', '/api/multi-control/focus-windows');
    expect(res.status).toBe(404);
  });

  it('GET /api/multi-control/cdp-status returns 404', async () => {
    const res = await request('GET', '/api/multi-control/cdp-status');
    expect(res.status).toBe(404);
  });

  it('POST /api/multi-control/window-position returns 404', async () => {
    const res = await request('POST', '/api/multi-control/window-position', { x: 100, y: 200 });
    expect(res.status).toBe(404);
  });

  it('GET /api/window-arranger/windows returns 404', async () => {
    const res = await request('GET', '/api/window-arranger/windows');
    expect(res.status).toBe(404);
  });

  it('POST /api/window-arranger/grid returns 404', async () => {
    const res = await request('POST', '/api/window-arranger/grid');
    expect(res.status).toBe(404);
  });

  it('POST /api/window-arranger/cascade returns 404', async () => {
    const res = await request('POST', '/api/window-arranger/cascade');
    expect(res.status).toBe(404);
  });

  it('POST /api/window-arranger/focus/123 returns 404', async () => {
    const res = await request('POST', '/api/window-arranger/focus/123');
    expect(res.status).toBe(404);
  });

  it('POST /api/window-arranger/close-all-tabs returns 404', async () => {
    const res = await request('POST', '/api/window-arranger/close-all-tabs');
    expect(res.status).toBe(404);
  });

  it('POST /api/window-arranger/open-links returns 404', async () => {
    const res = await request('POST', '/api/window-arranger/open-links', { links: ['http://example.com'] });
    expect(res.status).toBe(404);
  });
});
