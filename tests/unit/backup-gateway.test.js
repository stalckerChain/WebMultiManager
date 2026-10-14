import { describe, it, expect } from 'vitest';

const {
  RUNTIME_BACKUP_OPS,
  RUNTIME_BACKUP_TIMEOUT_MS,
  RUNTIME_BACKUP_DOWNLOAD_TIMEOUT_MS,
  BACKUP_DOWNLOAD_MAX_BYTES,
  isAllowedBackupPath,
  isAllowedBackupMethod,
  requestBackupRuntime,
} = require('../../src/control-plane/runtime-gateway.js');

const ALIAS = 'runtime-0123456789ab';
const TOKEN = 'backup-test-token-0123456789';

function unavailableError() {
  return expect.objectContaining({ code: 'RUNTIME_UNAVAILABLE' });
}

function upstreamError(status) {
  return expect.objectContaining({ code: 'RUNTIME_UPSTREAM', upstreamStatus: status });
}

describe('backup gateway allowlist + binary op (WMM-20261014-06)', () => {
  it('две литеральные операции, download помечен binaryResponse', () => {
    expect(RUNTIME_BACKUP_OPS.listBackups).toEqual({ method: 'GET', path: '/api/internal/backups' });
    expect(RUNTIME_BACKUP_OPS.downloadBackup).toEqual({ method: 'GET', path: '/api/internal/backups/:filename', binaryResponse: true });
    expect(RUNTIME_BACKUP_TIMEOUT_MS).toBe(5000);
    expect(RUNTIME_BACKUP_DOWNLOAD_TIMEOUT_MS).toBe(30000);
    expect(BACKUP_DOWNLOAD_MAX_BYTES).toBe(64 * 1024 * 1024);
  });

  it('isAllowedBackupPath: только две формы; traversal/extra вне', () => {
    const good = [
      '/api/internal/backups',
      '/api/internal/backups/app_20261014_101010.db',
      '/api/internal/backups/app_20261014_101010-2.db',
    ];
    for (const p of good) expect(isAllowedBackupPath(p), p).toBe(true);
    const bad = [
      '/api/internal/backups/',
      '/api/internal/backups/app_20261014_101010.db/extra',
      '/api/internal/backups/../../etc/passwd',
      '/api/internal/backups/..%2F..%2Fetc%2Fpasswd',
      '/api/internal/backups/%2Fetc%2Fpasswd',
      '/api/internal/backups/notes.txt',
      '/api/internal/backups/app_20261014_101010.db%00.txt',
      '/api/internal/backups/APP_20261014_101010.DB',
      '/api/internal',
      '/api/internal/backupsx',
    ];
    for (const p of bad) expect(isAllowedBackupPath(p), p).toBe(false);
  });

  it('isAllowedBackupMethod: только GET', () => {
    expect(isAllowedBackupMethod('GET', '/api/internal/backups')).toBe(true);
    expect(isAllowedBackupMethod('GET', '/api/internal/backups/app_20261014_101010.db')).toBe(true);
    expect(isAllowedBackupMethod('POST', '/api/internal/backups')).toBe(false);
    expect(isAllowedBackupMethod('DELETE', '/api/internal/backups/app_20261014_101010.db')).toBe(false);
  });

  it('missing credential / invalid alias / unknown op / bad filename -> UNAVAILABLE', async () => {
    await expect(requestBackupRuntime({ host: ALIAS, op: 'listBackups' })).rejects.toEqual(unavailableError());
    await expect(requestBackupRuntime({ bearerToken: TOKEN, host: 'bad host', op: 'listBackups' })).rejects.toEqual(unavailableError());
    await expect(requestBackupRuntime({ bearerToken: TOKEN, host: ALIAS, op: 'deleteBackup' })).rejects.toEqual(unavailableError());
    for (const filename of [
      '../etc/passwd',
      '..%2F..%2Fetc%2Fpasswd',
      'app_20261014_101010.db/../../etc/passwd',
      'notes.txt',
      'app_20261014_101010.db\x00',
      undefined,
      42,
    ]) {
      await expect(requestBackupRuntime({ bearerToken: TOKEN, host: ALIAS, op: 'downloadBackup', filename }))
        .rejects.toEqual(unavailableError());
    }
  });

  it('filename passed to the list op is rejected (unexpected)', async () => {
    await expect(requestBackupRuntime({ bearerToken: TOKEN, host: ALIAS, op: 'listBackups', filename: 'app_20261014_101010.db' }))
      .rejects.toEqual(unavailableError());
  });

  it('list resolves a parsed JSON array via requestFn stub', async () => {
    const seen = [];
    const res = await requestBackupRuntime({
      bearerToken: TOKEN,
      host: ALIAS,
      op: 'listBackups',
      requestFn: (call) => { seen.push(call); return Promise.resolve({ status: 200, body: [{ filename: 'app_20261014_101010.db', size: 10, created_at: null, integrity: 'ok' }] }); },
    });
    expect(seen[0]).toMatchObject({ host: ALIAS, op: 'listBackups', method: 'GET', path: '/api/internal/backups' });
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
  });

  it('list: non-array JSON body -> malformed UNAVAILABLE', async () => {
    await expect(requestBackupRuntime({
      bearerToken: TOKEN, host: ALIAS, op: 'listBackups',
      requestFn: () => Promise.resolve({ status: 200, body: { not: 'an array' } }),
    })).rejects.toEqual(unavailableError());
  });

  it('list: 503 upstream status -> RUNTIME_UPSTREAM', async () => {
    await expect(requestBackupRuntime({
      bearerToken: TOKEN, host: ALIAS, op: 'listBackups',
      requestFn: () => Promise.resolve({ status: 503, body: { error: 'boom' } }),
    })).rejects.toEqual(upstreamError(503));
  });

  it('download resolves a Buffer via requestFn stub', async () => {
    const seen = [];
    const buf = Buffer.from('SQLite-format-payload');
    const res = await requestBackupRuntime({
      bearerToken: TOKEN, host: ALIAS, op: 'downloadBackup', filename: 'app_20261014_101010.db',
      requestFn: (call) => { seen.push(call); return Promise.resolve({ status: 200, body: buf }); },
    });
    expect(seen[0]).toMatchObject({ op: 'downloadBackup', method: 'GET', path: '/api/internal/backups/app_20261014_101010.db' });
    expect(Buffer.isBuffer(res.body)).toBe(true);
    expect(res.body.equals(buf)).toBe(true);
  });

  it('download: empty buffer -> malformed UNAVAILABLE', async () => {
    await expect(requestBackupRuntime({
      bearerToken: TOKEN, host: ALIAS, op: 'downloadBackup', filename: 'app_20261014_101010.db',
      requestFn: () => Promise.resolve({ status: 200, body: Buffer.alloc(0) }),
    })).rejects.toEqual(unavailableError());
  });

  it('download: non-buffer body -> malformed UNAVAILABLE', async () => {
    await expect(requestBackupRuntime({
      bearerToken: TOKEN, host: ALIAS, op: 'downloadBackup', filename: 'app_20261014_101010.db',
      requestFn: () => Promise.resolve({ status: 200, body: 'text' }),
    })).rejects.toEqual(unavailableError());
  });

  it('download: oversize buffer -> oversized UNAVAILABLE', async () => {
    await expect(requestBackupRuntime({
      bearerToken: TOKEN, host: ALIAS, op: 'downloadBackup', filename: 'app_20261014_101010.db',
      requestFn: () => Promise.resolve({ status: 200, body: Buffer.alloc(BACKUP_DOWNLOAD_MAX_BYTES + 1) }),
    })).rejects.toEqual(unavailableError());
  });

  it('download: 404 upstream -> RUNTIME_UPSTREAM(404)', async () => {
    await expect(requestBackupRuntime({
      bearerToken: TOKEN, host: ALIAS, op: 'downloadBackup', filename: 'app_20261014_101010.db',
      requestFn: () => Promise.resolve({ status: 404, body: null }),
    })).rejects.toEqual(upstreamError(404));
  });

  it('requestFn rejection -> upstream failed UNAVAILABLE', async () => {
    await expect(requestBackupRuntime({
      bearerToken: TOKEN, host: ALIAS, op: 'downloadBackup', filename: 'app_20261014_101010.db',
      requestFn: () => Promise.reject(new Error('connect fail')),
    })).rejects.toEqual(unavailableError());
  });
});
