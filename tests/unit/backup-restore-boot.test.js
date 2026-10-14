import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import os from 'os';

const restore = require('../../src/backup/restore.js');
const {
  stageUploadedBackup,
  readRestoreMarker,
  applyPendingRestore,
  sweepRestoreDir,
  RUNTIME_APP_TABLES,
  CP_APP_TABLES,
} = restore;

let tmpDir;
let backupDir;
let restoreDir;

function makeRuntimeDb(filePath) {
  const db = new Database(filePath);
  db.exec('CREATE TABLE profiles (id TEXT PRIMARY KEY, name TEXT)');
  db.prepare('INSERT INTO profiles (id, name) VALUES (?, ?)').run('p-1', 'profile-one');
  db.close();
}

function makeLiveDb(filePath) {
  const db = new Database(filePath);
  db.exec('CREATE TABLE profiles (id TEXT PRIMARY KEY, name TEXT)');
  db.prepare('INSERT INTO profiles (id, name) VALUES (?, ?)').run('p-live', 'live-profile');
  db.close();
}

function bufferOf(filePath) {
  return fs.readFileSync(filePath);
}

// Собирает строки логов для проверок «громкого» лога. Pino-стиль:
// error(obj, msg) — сохраняем оба аргумента.
function captureLogger() {
  const lines = [];
  const push = (obj, msg) => lines.push(typeof obj === 'string' ? { msg: obj } : { ...(obj && typeof obj === 'object' ? obj : {}), ...(typeof msg === 'string' ? { msg } : {}) });
  return { logger: { info: push, warn: push, error: push }, lines };
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-restore-boot-'));
  backupDir = path.join(tmpDir, 'backups');
  restoreDir = path.join(backupDir, 'restore');
  fs.mkdirSync(restoreDir, { recursive: true });
});

afterEach(() => {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('boot hook applyPendingRestore — deps-инжект (TASK §4/§7 п.2)', () => {
  it('boot без маркера: ноль поведения (регрессия bootstrap)', async () => {
    const livePath = path.join(tmpDir, 'app.db');
    makeLiveDb(livePath);
    const before = bufferOf(livePath).toString('hex');
    let called = 0;
    const result = await applyPendingRestore({
      backupDir,
      liveDbPath: livePath,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      copyFn: async () => { called += 1; },
    });
    expect(result).toEqual({ applied: false, reason: null });
    expect(called).toBe(0); // копирование не запускалось вовсе
    expect(bufferOf(livePath).toString('hex')).toBe(before);
  });

  it('инжектируемый copyFn используется для pre-restore (без реальной ФС-копии)', async () => {
    const src = path.join(tmpDir, 'runtime.db');
    makeRuntimeDb(src);
    stageUploadedBackup({ backupDir, buffer: bufferOf(src) });
    const livePath = path.join(tmpDir, 'app.db');
    makeLiveDb(livePath);

    const copies = [];
    const copyFn = async (from, to) => {
      copies.push({ from, to });
      // Имитируем копирование в память, чтобы не трогать реальный live.
      fs.writeFileSync(to, bufferOf(from));
    };
    await applyPendingRestore({ backupDir, liveDbPath: livePath, logger: { info: () => {}, warn: () => {}, error: () => {} }, copyFn });
    expect(copies).toHaveLength(1);
    expect(copies[0].from).toBe(livePath);
    expect(copies[0].to).toMatch(/pre-restore-\d{8}_\d{6}\.db$/);
  });

  it('полный boot-цикл: stage -> apply -> данные staged, маркер съеден', async () => {
    const src = path.join(tmpDir, 'runtime.db');
    makeRuntimeDb(src);
    stageUploadedBackup({ backupDir, buffer: bufferOf(src) });
    const livePath = path.join(tmpDir, 'app.db');
    makeLiveDb(livePath);

    await applyPendingRestore({
      backupDir,
      liveDbPath: livePath,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      copyFn: async (from, to) => fs.copyFileSync(from, to),
    });

    const live = new Database(livePath, { readonly: true });
    const ids = live.prepare('SELECT id FROM profiles ORDER BY id').all().map((r) => r.id);
    live.close();
    expect(ids).toEqual(['p-1']); // данные staged, не live
    expect(readRestoreMarker(backupDir)).toBe(null);
  });

  it('битый staged: громкий error-лог, живой цел, маркер съеден', async () => {
    const src = path.join(tmpDir, 'runtime.db');
    makeRuntimeDb(src);
    const staged = stageUploadedBackup({ backupDir, buffer: bufferOf(src) });
    const livePath = path.join(tmpDir, 'app.db');
    makeLiveDb(livePath);
    const before = bufferOf(livePath).toString('hex');
    fs.writeFileSync(path.join(restoreDir, staged.staged), 'corrupted');

    const { logger, lines } = captureLogger();
    const result = await applyPendingRestore({ backupDir, liveDbPath: livePath, logger });
    expect(result.applied).toBe(false);
    expect(lines.some((l) => l.reason)).toBe(true);
    expect(lines.some((l) => typeof l.msg === 'string' && l.msg.includes('marker consumed'))).toBe(true);
    expect(readRestoreMarker(backupDir)).toBe(null);
    expect(fs.existsSync(path.join(restoreDir, staged.staged))).toBe(true);
    expect(bufferOf(livePath).toString('hex')).toBe(before);
  });

  it('повторный boot после неудачи: маркера нет — ноль поведения (не ретраит)', async () => {
    const src = path.join(tmpDir, 'runtime.db');
    makeRuntimeDb(src);
    const staged = stageUploadedBackup({ backupDir, buffer: bufferOf(src) });
    const livePath = path.join(tmpDir, 'app.db');
    makeLiveDb(livePath);
    fs.writeFileSync(path.join(restoreDir, staged.staged), 'corrupted');

    await applyPendingRestore({ backupDir, liveDbPath: livePath, logger: { info: () => {}, warn: () => {}, error: () => {} } });
    // Второй «загрузочный» проход: маркера нет, поведение нулевое.
    const second = await applyPendingRestore({ backupDir, liveDbPath: livePath, logger: { info: () => {}, warn: () => {}, error: () => {} } });
    expect(second).toEqual({ applied: false, reason: null });
  });

  it('cp-контур: applyPendingRestore с CP_APP_TABLES применяет cp-бэкап', async () => {
    const src = path.join(tmpDir, 'cp.db');
    const cdb = new Database(src);
    cdb.exec('CREATE TABLE cp_users (user_id TEXT PRIMARY KEY)');
    cdb.prepare('INSERT INTO cp_users (user_id) VALUES (?)').run('u-1');
    cdb.close();
    stageUploadedBackup({ backupDir, buffer: bufferOf(src), appTables: CP_APP_TABLES });
    const livePath = path.join(tmpDir, 'control-plane.db');
    const ldb = new Database(livePath);
    ldb.exec('CREATE TABLE cp_users (user_id TEXT PRIMARY KEY)');
    ldb.close();

    const result = await applyPendingRestore({
      backupDir,
      liveDbPath: livePath,
      appTables: CP_APP_TABLES,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      copyFn: async (from, to) => fs.copyFileSync(from, to),
    });
    expect(result.applied).toBe(true);
    const live = new Database(livePath, { readonly: true });
    expect(live.prepare('SELECT COUNT(*) AS c FROM cp_users').get().c).toBe(1);
    live.close();
  });

  it('retention-проход после boot: stale staged удалён', () => {
    const stale = path.join(restoreDir, 'staged-20200101_000000.db');
    fs.writeFileSync(stale, 'x');
    const t = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    fs.utimesSync(stale, t, t);
    const deleted = sweepRestoreDir(backupDir);
    expect(deleted).toBe(1);
    expect(fs.existsSync(stale)).toBe(false);
  });

  it('runtime appTables экспортируется и содержит profiles', () => {
    expect(RUNTIME_APP_TABLES).toContain('profiles');
    expect(CP_APP_TABLES).toContain('cp_users');
  });
});

describe('applyCpRestoreOnBoot — CP-boot-хук до initControlPlaneDb (review A)', () => {
  // Требуем функцию из scripts/webmm-control-plane.js — ревью A: хук
  // должен быть именованной функцией с top-level path (ReferenceError в
  // main'е глушился try/catch и хук не выполнялся никогда).
  const { applyCpRestoreOnBoot } = require('../../scripts/webmm-control-plane.js');

  it('staged применён до init: live = staged, маркер съеден', async () => {
    const cpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-boot-'));
    const cpDbPath = path.join(cpDir, 'control-plane.db');
    const cpBackupDir = path.join(cpDir, 'backups');
    const cpRestoreDir = path.join(cpBackupDir, 'restore');
    fs.mkdirSync(cpRestoreDir, { recursive: true });

    // staged-файл с cp_users.
    const stagedSrc = path.join(cpDir, 'staged.db');
    const sdb = new Database(stagedSrc);
    sdb.exec('CREATE TABLE cp_users (user_id TEXT PRIMARY KEY)');
    sdb.prepare('INSERT INTO cp_users (user_id) VALUES (?)').run('u-restored');
    sdb.close();
    const staged = stageUploadedBackup({ backupDir: cpBackupDir, buffer: bufferOf(stagedSrc), appTables: CP_APP_TABLES });

    // Живая CP-БД.
    const ldb = new Database(cpDbPath);
    ldb.exec('CREATE TABLE cp_users (user_id TEXT PRIMARY KEY)');
    ldb.prepare('INSERT INTO cp_users (user_id) VALUES (?)').run('u-live');
    ldb.close();

    await applyCpRestoreOnBoot({
      cpDbPath,
      getBackupDir: () => path.join(cpDir, 'backups'),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });

    const live = new Database(cpDbPath, { readonly: true });
    const rows = live.prepare('SELECT user_id FROM cp_users').all();
    live.close();
    expect(rows.map((r) => r.user_id)).toEqual(['u-restored']);
    expect(readRestoreMarker(cpBackupDir)).toBe(null);
    expect(fs.existsSync(path.join(cpRestoreDir, staged.staged))).toBe(false);
    // pre-restore копия + sidecar (review D).
    const pre = fs.readdirSync(cpBackupDir).filter((f) => f.startsWith('pre-restore-') && f.endsWith('.db'));
    expect(pre).toHaveLength(1);
    expect(fs.existsSync(path.join(cpBackupDir, pre[0].replace(/\.db$/, '') + '.sidecar.json'))).toBe(true);
    fs.rmSync(cpDir, { recursive: true, force: true });
  });

  it('без маркера — ноль поведения (живая CP-БД не тронута)', async () => {
    const cpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-boot-'));
    const cpDbPath = path.join(cpDir, 'control-plane.db');
    const ldb = new Database(cpDbPath);
    ldb.exec('CREATE TABLE cp_users (user_id TEXT PRIMARY KEY)');
    ldb.prepare('INSERT INTO cp_users (user_id) VALUES (?)').run('u-live');
    ldb.close();
    const before = bufferOf(cpDbPath).toString('hex');
    await applyCpRestoreOnBoot({
      cpDbPath,
      getBackupDir: () => path.join(cpDir, 'backups'),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    expect(bufferOf(cpDbPath).toString('hex')).toBe(before);
    fs.rmSync(cpDir, { recursive: true, force: true });
  });

  it('битый staged — boot на живой, маркер съеден, staged цел', async () => {
    const cpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-boot-'));
    const cpDbPath = path.join(cpDir, 'control-plane.db');
    const cpBackupDir = path.join(cpDir, 'backups');
    fs.mkdirSync(path.join(cpBackupDir, 'restore'), { recursive: true });
    const stagedSrc = path.join(cpDir, 'staged.db');
    const sdb = new Database(stagedSrc);
    sdb.exec('CREATE TABLE cp_users (user_id TEXT PRIMARY KEY)');
    sdb.close();
    const staged = stageUploadedBackup({ backupDir: cpBackupDir, buffer: bufferOf(stagedSrc), appTables: CP_APP_TABLES });
    const ldb = new Database(cpDbPath);
    ldb.exec('CREATE TABLE cp_users (user_id TEXT PRIMARY KEY)');
    ldb.close();
    const before = bufferOf(cpDbPath).toString('hex');
    fs.writeFileSync(path.join(cpBackupDir, 'restore', staged.staged), 'corrupted');
    await applyCpRestoreOnBoot({
      cpDbPath,
      getBackupDir: () => path.join(cpDir, 'backups'),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    expect(readRestoreMarker(cpBackupDir)).toBe(null);
    expect(fs.existsSync(path.join(cpBackupDir, 'restore', staged.staged))).toBe(true);
    expect(bufferOf(cpDbPath).toString('hex')).toBe(before);
    fs.rmSync(cpDir, { recursive: true, force: true });
  });
});

describe('restore-stage oversize middleware — 413 (review B)', () => {
  const { restoreStageOversizeHandler } = require('../../src/api/backups.js');

  it('entity.too.large → 413 INVALID_RESTORE_INPUT', () => {
    let status = null;
    let body = null;
    const res = { status: (s) => { status = s; return res; }, json: (b) => { body = b; return res; } };
    restoreStageOversizeHandler(Object.assign(new Error('too large'), { type: 'entity.too.large' }), {}, res, () => { throw new Error('next called'); });
    expect(status).toBe(413);
    expect(body.error.code).toBe('INVALID_RESTORE_INPUT');
  });

  it('прочие ошибки → next (не наш путь)', () => {
    let nextCalled = false;
    const res = { status: () => res, json: () => res };
    restoreStageOversizeHandler(Object.assign(new Error('other'), { type: 'entity.parse.failed' }), {}, res, () => { nextCalled = true; });
    expect(nextCalled).toBe(true);
  });
});

describe('pre-restore sidecar + integrity (review D)', () => {
  it('после apply pre-restore имеет sidecar с integrity', async () => {
    const src = path.join(tmpDir, 'runtime.db');
    makeRuntimeDb(src);
    stageUploadedBackup({ backupDir, buffer: bufferOf(src) });
    const livePath = path.join(tmpDir, 'app.db');
    makeLiveDb(livePath);
    await applyPendingRestore({
      backupDir,
      liveDbPath: livePath,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      copyFn: async (from, to) => fs.copyFileSync(from, to),
    });
    const pre = fs.readdirSync(backupDir).filter((f) => f.startsWith('pre-restore-') && f.endsWith('.db'));
    expect(pre).toHaveLength(1);
    const sidecarPath = path.join(backupDir, pre[0].replace(/\.db$/, '') + '.sidecar.json');
    expect(fs.existsSync(sidecarPath)).toBe(true);
    const sidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
    expect(sidecar.integrity).toBe('ok');
  });
});
