import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'crypto';
import Database from 'better-sqlite3';

const KEY = crypto.randomBytes(32).toString('hex');
let origKey;

beforeEach(() => {
  origKey = process.env.WEBMM_DATA_ENCRYPTION_KEY;
  process.env.WEBMM_DATA_ENCRYPTION_KEY = KEY;
});

afterEach(() => {
  if (origKey === undefined) delete process.env.WEBMM_DATA_ENCRYPTION_KEY;
  else process.env.WEBMM_DATA_ENCRYPTION_KEY = origKey;
});

function openDb() {
  const { createTables } = require('../../src/db/schema.js');
  const { createProxyQueries } = require('../../src/db/queries.js');
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  createTables(db);
  return { db, proxies: createProxyQueries(db) };
}

describe('proxy store encryption', () => {
  it('stores new credentials encrypted, never plaintext', () => {
    const { db, proxies } = openDb();
    try {
      const created = proxies.createSecure({ type: 'http', host: 'proxy.example.com', port: 8080, username: 'storeuser7', password: 'storepass7' });
      expect(created.username).toBeNull();
      expect(created.password).toBeNull();
      expect(created.username_enc).toBeTruthy();
      expect(created.password_enc).toBeTruthy();
      expect(created.enc_version).toBe(1);
      const raw = db.prepare('SELECT username, password, username_enc FROM proxies WHERE id = ?').get(created.id);
      expect(raw.username).toBeNull();
      expect(raw.password).toBeNull();
      expect(String(raw.username_enc)).not.toContain('storeuser7');
      const auth = proxies.getProxyAuth(created);
      expect(auth).toEqual({ username: 'storeuser7', password: 'storepass7' });
    } finally {
      db.close();
    }
  });

  it('fails closed when the data key is missing', () => {
    const { db, proxies } = openDb();
    try {
      delete process.env.WEBMM_DATA_ENCRYPTION_KEY;
      expect(() => proxies.createSecure({ type: 'http', host: 'h.example.com', port: 8080, username: 'u', password: 'p' }))
        .toThrowError(expect.objectContaining({ code: 'INVALID_DATA_ENCRYPTION_KEY' }));
      expect(db.prepare('SELECT COUNT(*) AS n FROM proxies').get().n).toBe(0);
    } finally {
      db.close();
    }
  });

  it('rejects one-sided credentials', () => {
    const { db, proxies } = openDb();
    try {
      expect(() => proxies.createSecure({ type: 'http', host: 'h.example.com', port: 8080, username: 'u' }))
        .toThrowError(expect.objectContaining({ code: 'INVALID_PROXY_INPUT' }));
    } finally {
      db.close();
    }
  });

  it('encrypts on explicit credential update and clears legacy columns', () => {
    const { db, proxies } = openDb();
    try {
      db.prepare("INSERT INTO proxies (type, host, port, username, password, is_active) VALUES ('http','legacy.example.com',8080,'old-u','old-p',1)").run();
      const legacy = db.prepare('SELECT * FROM proxies WHERE host = ?').get('legacy.example.com');
      expect(() => proxies.getProxyAuth(legacy)).toThrowError(
        expect.objectContaining({ code: 'PROXY_LEGACY_AUTH_BLOCKED' }),
      );
      const updated = proxies.updateSecure(legacy.id, { username: 'new-u', password: 'new-p' });
      expect(updated.username).toBeNull();
      expect(updated.password).toBeNull();
      expect(updated.username_enc).toBeTruthy();
      expect(proxies.getProxyAuth(updated)).toEqual({ username: 'new-u', password: 'new-p' });
    } finally {
      db.close();
    }
  });

  it('preserves credentials on unrelated update and clears on explicit null', () => {
    const { db, proxies } = openDb();
    try {
      const created = proxies.createSecure({ type: 'http', host: 'h.example.com', port: 8080, username: 'u', password: 'p' });
      const kept = proxies.updateSecure(created.id, { host: 'h2.example.com' });
      expect(kept.host).toBe('h2.example.com');
      expect(proxies.getProxyAuth(kept)).toEqual({ username: 'u', password: 'p' });
      const cleared = proxies.updateSecure(created.id, { username: null, password: null });
      expect(proxies.hasProxyAuth(cleared)).toBe(false);
      expect(proxies.getProxyAuth(cleared)).toEqual({ username: null, password: null });
    } finally {
      db.close();
    }
  });

  it('safe record omits secrets and ciphertext', () => {
    const { db, proxies } = openDb();
    try {
      const created = proxies.createSecure({ type: 'socks5', host: 'h.example.com', port: 1080, username: 'secretuser9', password: 'secretpass9' });
      const safe = proxies.toSafeRecord(created);
      expect(safe).toMatchObject({ id: created.id, type: 'socks5', host: 'h.example.com', port: 1080, has_auth: true, is_active: true });
      const json = JSON.stringify(safe);
      expect(json).not.toContain('secretuser9');
      expect(json).not.toContain('secretpass9');
      expect(json).not.toContain(String(created.username_enc));
      expect('username' in safe).toBe(false);
      expect('username_enc' in safe).toBe(false);
      expect('proxy_rotation_url' in safe).toBe(false);
      expect('last_ip' in safe).toBe(false);
    } finally {
      db.close();
    }
  });

  it('migration is idempotent and additive', () => {
    const { createTables, migrateTables } = require('../../src/db/schema.js');
    const db = new Database(':memory:');
    try {
      db.pragma('foreign_keys = ON');
      createTables(db);
      migrateTables(db);
      migrateTables(db);
      const cols = db.pragma('table_info(proxies)').map((r) => r.name);
      for (const c of ['username_enc', 'password_enc', 'enc_version']) {
        expect(cols).toContain(c);
      }
    } finally {
      db.close();
    }
  });
});
