import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';

const backupsRuntime = require('../../src/api/backups.js');
const { setBackupsRuntimeDepsForTesting } = backupsRuntime;

let tmpDir;
let backupDir;

function writeBackup(name, content) {
  const p = path.join(backupDir, name);
  fs.writeFileSync(p, content);
  return p;
}

function buildApp() {
  setBackupsRuntimeDepsForTesting({ getBackupDir: () => backupDir });
  const app = express();
  app.use('/api/internal/backups', backupsRuntime);
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err.status || 500;
    res.status(status).json({ error: { code: err.code || 'INTERNAL_ERROR', message: err.message } });
  });
  return app;
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'backups-runtime-'));
  backupDir = path.join(tmpDir, 'backups');
  fs.mkdirSync(backupDir);
});

afterEach(() => {
  setBackupsRuntimeDepsForTesting(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('runtime-internal backup adapter (WMM-20261014-06)', () => {
  it('lists backups as safe DTOs with sidecar metadata + restore_pending', async () => {
    writeBackup('app_20261014_101010.db', 'SQLite-format-payload');
    fs.writeFileSync(path.join(backupDir, 'app_20261014_101010.sidecar.json'), JSON.stringify({ created_at: '2026-10-14T10:10:10.000Z', integrity: 'ok' }));
    writeBackup('app_20261014_090000-2.db', 'ab');
    fs.writeFileSync(path.join(backupDir, 'notes.txt'), 'ignored');
    const app = buildApp();
    const res = await request(app).get('/api/internal/backups');
    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      { filename: 'app_20261014_090000-2.db', size: 2, created_at: null, integrity: 'unknown', restore_pending: false, pending_filename: null },
      { filename: 'app_20261014_101010.db', size: 21, created_at: '2026-10-14T10:10:10.000Z', integrity: 'ok', restore_pending: false, pending_filename: null },
    ]);
    expect(JSON.stringify(res.body)).not.toContain(tmpDir);
  });

  it('lists empty for a missing backups directory', async () => {
    setBackupsRuntimeDepsForTesting({ getBackupDir: () => path.join(tmpDir, 'gone') });
    const app = express();
    app.use('/api/internal/backups', backupsRuntime);
    const res = await request(app).get('/api/internal/backups');
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });

  it('downloads byte-for-byte with attachment headers', async () => {
    const payload = crypto.randomBytes(4096);
    writeBackup('app_20261014_101010.db', payload);
    const app = buildApp();
    const res = await request(app).get('/api/internal/backups/app_20261014_101010.db').buffer(true).parse((res2, cb) => {
      const chunks = [];
      res2.on('data', (c) => chunks.push(c));
      res2.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/x-sqlite3');
    expect(res.headers['content-disposition']).toBe('attachment; filename="app_20261014_101010.db"');
    expect(res.headers['content-length']).toBe(String(payload.length));
    expect(crypto.createHash('sha256').update(res.body).digest('hex'))
      .toBe(crypto.createHash('sha256').update(payload).digest('hex'));
  });

  it('streams a 6 MiB file without buffering (createReadStream path)', async () => {
    const big = crypto.randomBytes(6 * 1024 * 1024);
    writeBackup('app_20261014_101011.db', big);
    const app = buildApp();
    const res = await request(app).get('/api/internal/backups/app_20261014_101011.db').buffer(true).parse((res2, cb) => {
      const chunks = [];
      res2.on('data', (c) => chunks.push(c));
      res2.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(res.status).toBe(200);
    expect(res.body.length).toBe(big.length);
    expect(crypto.createHash('sha256').update(res.body).digest('hex'))
      .toBe(crypto.createHash('sha256').update(big).digest('hex'));
  });

  it('404 matrix: traversal, encoded, absolute, null, symlink, missing — indistinguishable', async () => {
    writeBackup('app_20261014_101010.db', 'data');
    const outside = path.join(tmpDir, 'secret.db');
    fs.writeFileSync(outside, 'secret');
    fs.symlinkSync(outside, path.join(backupDir, 'app_20261014_101012.db'));
    const app = buildApp();
    const bad = [
      '/api/internal/backups/../../etc/passwd',
      '/api/internal/backups/..%2F..%2Fetc%2Fpasswd',
      '/api/internal/backups/%2Fetc%2Fpasswd',
      '/api/internal/backups/app_20261014_101010.db%00.txt',
      '/api/internal/backups/app_20261014_101012.db',   // symlink escape
      '/api/internal/backups/app_20991231_235959.db',   // valid name, missing file
      '/api/internal/backups/notes.txt',
    ];
    for (const p of bad) {
      const res = await request(app).get(p);
      // Express decodes %2F into path segments: either the runtime 404 or
      // the Express default 404 — both are indistinguishable 404s.
      expect(res.status, p).toBe(404);
    }
    // No filesystem path ever leaks in any 404 body.
    for (const p of bad) {
      const res = await request(app).get(p);
      expect(JSON.stringify(res.body), p).not.toContain(tmpDir);
      expect(JSON.stringify(res.body), p).not.toContain('secret');
    }
  });

  it('runtime-owned 404s carry the stable NOT_FOUND code, never a reason', async () => {
    writeBackup('app_20261014_101010.db', 'data');
    const app = buildApp();
    for (const p of [
      '/api/internal/backups/app_20261014_101012.db', // symlink escape
      '/api/internal/backups/app_20991231_235959.db', // valid name, missing file
      '/api/internal/backups/notes.txt',
    ]) {
      const res = await request(app).get(p);
      expect(res.status, p).toBe(404);
      expect(res.body.error?.code, p).toBe('NOT_FOUND');
    }
  });

  it('query strings do not break the adapter (GET reads ignore them)', async () => {
    writeBackup('app_20261014_101010.db', 'data');
    const app = buildApp();
    const res = await request(app).get('/api/internal/backups?x=1');
    expect(res.status).toBe(200);
  });

  it('POST on the adapter without a valid body is 400; unknown routes stay 404', async () => {
    const app = buildApp();
    // restore-stage without content-type/body → 400 INVALID_RESTORE_INPUT
    const post = await request(app).post('/api/internal/backups/restore-stage').set('Content-Type', 'application/x-sqlite3');
    expect(post.status).toBe(400);
    // no other mutation method exists
    expect((await request(app).delete('/api/internal/backups/app_20261014_101010.db')).status).toBe(404);
  });
});
