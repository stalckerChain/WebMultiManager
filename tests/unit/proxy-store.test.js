import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';

function openDb() {
  const { createTables, migrateTables } = require('../../src/db/schema.js');
  const { createProxyQueries } = require('../../src/db/queries.js');
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  createTables(db);
  migrateTables(db);
  return { db, proxies: createProxyQueries(db) };
}

describe('proxy store plaintext owner model (rev3)', () => {
  it('stores the owner pair in plaintext username/password columns', () => {
    const { db, proxies } = openDb();
    try {
      const created = proxies.create({ type: 'http', host: 'proxy.example.com', port: 8080, username: 'owner-u', password: 'owner-p' });
      expect(created.username).toBe('owner-u');
      expect(created.password).toBe('owner-p');
      const raw = db.prepare('SELECT username, password FROM proxies WHERE id = ?').get(created.id);
      expect(raw).toEqual({ username: 'owner-u', password: 'owner-p' });
    } finally {
      db.close();
    }
  });

  it('owner record carries the pair plus has_auth', () => {
    const { db, proxies } = openDb();
    try {
      const created = proxies.create({ type: 'socks5', host: 'h.example.com', port: 1080, username: 'u9', password: 'p9' });
      const owner = proxies.toOwnerRecord(created);
      expect(owner).toMatchObject({ id: created.id, username: 'u9', password: 'p9', has_auth: true, is_active: true });
      expect('username_enc' in owner).toBe(false);
      expect('proxy_rotation_url' in owner).toBe(false);
      expect('last_ip' in owner).toBe(false);
    } finally {
      db.close();
    }
  });

  it('updateV1 replaces the pair, keeps on omit, clears on null/null, rejects one-sided', () => {
    const { db, proxies } = openDb();
    try {
      const created = proxies.create({ type: 'http', host: 'h.example.com', port: 8080, username: 'u', password: 'p' });
      const kept = proxies.updateV1(created.id, { port: 9090 });
      expect(kept.port).toBe(9090);
      expect(proxies.toOwnerRecord(kept)).toMatchObject({ username: 'u', password: 'p' });
      const replaced = proxies.updateV1(created.id, { username: 'n-u', password: 'n-p' });
      expect(proxies.toOwnerRecord(replaced)).toMatchObject({ username: 'n-u', password: 'n-p' });
      expect(() => proxies.updateV1(created.id, { username: 'one-sided' }))
        .toThrowError(expect.objectContaining({ code: 'INVALID_PROXY_INPUT' }));
      const cleared = proxies.updateV1(created.id, { username: null, password: null });
      expect(proxies.toOwnerRecord(cleared)).toMatchObject({ username: null, password: null, has_auth: false });
    } finally {
      db.close();
    }
  });

  it('fresh schema has no cipher columns and no key requirement', () => {
    const { createTables, migrateTables } = require('../../src/db/schema.js');
    const db = new Database(':memory:');
    try {
      db.pragma('foreign_keys = ON');
      createTables(db);
      migrateTables(db);
      migrateTables(db);
      const cols = db.pragma('table_info(proxies)').map((r) => r.name);
      expect(cols).not.toContain('username_enc');
      expect(cols).not.toContain('password_enc');
      expect(cols).not.toContain('enc_version');
      expect(cols).toContain('username');
      expect(cols).toContain('password');
      // No cipher artefacts anywhere near the schema/query source.
      const fs = require('fs');
      const path = require('path');
      const repo = path.resolve(__dirname, '..', '..');
      for (const rel of ['src/db/schema.js', 'src/db/queries.js', 'src/api/proxies-runtime.js']) {
        const src = fs.readFileSync(path.join(repo, rel), 'utf8');
        for (const banned of ['username_enc', 'password_enc', 'enc_version', 'WEBMM_DATA_ENCRYPTION_KEY', 'proxy-crypto']) {
          expect(src).not.toContain(banned);
        }
      }
    } finally {
      db.close();
    }
  });
});
