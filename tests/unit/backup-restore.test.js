import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import os from 'os';

const restore = require('../../src/backup/restore.js');
const {
  stageUploadedBackup,
  readRestoreMarker,
  consumeRestoreMarker,
  verifyStagedBackup,
  applyPendingRestore,
  sweepRestoreDir,
  getRestoreDir,
  RUNTIME_APP_TABLES,
  CP_APP_TABLES,
  invalidRestoreInput,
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

function makeCpDb(filePath) {
  const db = new Database(filePath);
  db.exec('CREATE TABLE cp_users (user_id TEXT PRIMARY KEY)');
  db.close();
}

function bufferOf(filePath) {
  return fs.readFileSync(filePath);
}

function silentLogger() {
  return { info: () => {}, warn: () => {}, error: () => {} };
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-restore-'));
  backupDir = path.join(tmpDir, 'backups');
  restoreDir = path.join(backupDir, 'restore');
  fs.mkdirSync(restoreDir, { recursive: true });
});

afterEach(() => {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('verifyStagedBackup — валидация staged (TASK §5 пп.2-3)', () => {
  it('валидный runtime-бэкап с таблицей profiles — ok', () => {
    const src = path.join(tmpDir, 'runtime.db');
    makeRuntimeDb(src);
    expect(verifyStagedBackup(src, RUNTIME_APP_TABLES)).toEqual({ ok: true });
  });

  it('битый файл — не ok, причина integrity', () => {
    const src = path.join(tmpDir, 'broken.db');
    fs.writeFileSync(src, 'not-a-sqlite-file');
    const result = verifyStagedBackup(src, RUNTIME_APP_TABLES);
    expect(result.ok).toBe(false);
    expect(result.reason).toBeTruthy();
  });

  it('валидный SQLite чужой схемы (нет таблиц приложения) — не ok', () => {
    const src = path.join(tmpDir, 'foreign.db');
    const db = new Database(src);
    db.exec('CREATE TABLE other_stuff (id INTEGER PRIMARY KEY)');
    db.close();
    const result = verifyStagedBackup(src, RUNTIME_APP_TABLES);
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/missing application tables/);
  });

  it('cp-бэкап проверяется по cp_users', () => {
    const src = path.join(tmpDir, 'cp.db');
    makeCpDb(src);
    expect(verifyStagedBackup(src, CP_APP_TABLES)).toEqual({ ok: true });
    expect(verifyStagedBackup(src, RUNTIME_APP_TABLES).ok).toBe(false);
  });

  it('отсутствующий файл — не ok', () => {
    expect(verifyStagedBackup(path.join(tmpDir, 'missing.db')).ok).toBe(false);
  });
});

describe('stageUploadedBackup — stage + маркер (TASK §5 пп.1,5)', () => {
  it('валидный бэкап: staged-файл + маркер + restore_pending', () => {
    const src = path.join(tmpDir, 'runtime.db');
    makeRuntimeDb(src);
    const result = stageUploadedBackup({ backupDir, buffer: bufferOf(src) });
    expect(result.restore_pending).toBe(true);
    expect(result.staged).toMatch(/^staged-\d{8}_\d{6}(-\d+)?\.db$/);
    expect(fs.existsSync(path.join(restoreDir, result.staged))).toBe(true);

    const marker = readRestoreMarker(backupDir);
    expect(marker.filename).toBe(result.staged);
    expect(marker.requested_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('имя клиента не используется нигде — только серверное staged-имя', () => {
    const src = path.join(tmpDir, 'my-secret-name.db');
    makeRuntimeDb(src);
    const result = stageUploadedBackup({ backupDir, buffer: bufferOf(src) });
    expect(result.staged).not.toContain('my-secret-name');
    expect(readRestoreMarker(backupDir).filename).toBe(result.staged);
  });

  it('перезаливка заменяет: один staged, один маркер, старых кусков нет', () => {
    const src = path.join(tmpDir, 'runtime.db');
    makeRuntimeDb(src);
    const first = stageUploadedBackup({ backupDir, buffer: bufferOf(src) });
    // Небольшая задержка гарантирует новый stamp; даже при коллизии
    // суффикс -N разрешает имя — главное: старый файл удалён.
    const second = stageUploadedBackup({ backupDir, buffer: bufferOf(src) });
    expect(fs.existsSync(path.join(restoreDir, first.staged))).toBe(false);
    expect(fs.existsSync(path.join(restoreDir, second.staged))).toBe(true);
    const stagedFiles = fs.readdirSync(restoreDir).filter((f) => f.startsWith('staged-') && f.endsWith('.db'));
    expect(stagedFiles).toEqual([second.staged]);
    expect(readRestoreMarker(backupDir).filename).toBe(second.staged);
  });

  it('битый файл — 400-код, ничего не сохранено', () => {
    expect(() => stageUploadedBackup({ backupDir, buffer: Buffer.from('garbage') }))
      .toThrow(expect.objectContaining({ code: 'INVALID_RESTORE_INPUT' }));
    expect(fs.readdirSync(restoreDir)).toEqual([]);
    expect(readRestoreMarker(backupDir)).toBe(null);
  });

  it('чужой схемы — 400-код, ничего не сохранено', () => {
    const src = path.join(tmpDir, 'foreign.db');
    const db = new Database(src);
    db.exec('CREATE TABLE other_stuff (id INTEGER PRIMARY KEY)');
    db.close();
    expect(() => stageUploadedBackup({ backupDir, buffer: bufferOf(src) }))
      .toThrow(expect.objectContaining({ code: 'INVALID_RESTORE_INPUT' }));
    expect(fs.readdirSync(restoreDir)).toEqual([]);
  });

  it('пустой буфер — 400-код', () => {
    expect(() => stageUploadedBackup({ backupDir, buffer: Buffer.alloc(0) }))
      .toThrow(expect.objectContaining({ code: 'INVALID_RESTORE_INPUT' }));
    expect(() => stageUploadedBackup({ backupDir, buffer: null }))
      .toThrow(expect.objectContaining({ code: 'INVALID_RESTORE_INPUT' }));
  });

  it('cp-бэкап стейджится по cp_users', () => {
    const src = path.join(tmpDir, 'cp.db');
    makeCpDb(src);
    const result = stageUploadedBackup({ backupDir, buffer: bufferOf(src), appTables: CP_APP_TABLES });
    expect(result.restore_pending).toBe(true);
    // Тот же файл под runtime-таблицами отклоняется.
    expect(() => stageUploadedBackup({ backupDir, buffer: bufferOf(src) }))
      .toThrow(expect.objectContaining({ code: 'INVALID_RESTORE_INPUT' }));
  });
});

describe('readRestoreMarker / consumeRestoreMarker — маркер (TASK §5 п.6)', () => {
  it('нет маркера — null', () => {
    expect(readRestoreMarker(backupDir)).toBe(null);
  });

  it('битый маркер ведёт себя как отсутствие', () => {
    fs.writeFileSync(path.join(restoreDir, 'restore.json'), '{broken');
    expect(readRestoreMarker(backupDir)).toBe(null);
  });

  it('consume удаляет маркер, идемпотентен', () => {
    const src = path.join(tmpDir, 'runtime.db');
    makeRuntimeDb(src);
    stageUploadedBackup({ backupDir, buffer: bufferOf(src) });
    consumeRestoreMarker(backupDir);
    expect(readRestoreMarker(backupDir)).toBe(null);
    consumeRestoreMarker(backupDir); // повтор — не падает
    expect(readRestoreMarker(backupDir)).toBe(null);
  });
});

describe('applyPendingRestore — boot-хук (TASK §4/§5 пп.1,2)', () => {
  function stageValid() {
    const src = path.join(tmpDir, 'runtime.db');
    makeRuntimeDb(src);
    return stageUploadedBackup({ backupDir, buffer: bufferOf(src) });
  }

  function makeLive() {
    const livePath = path.join(tmpDir, 'app.db');
    const db = new Database(livePath);
    db.exec('CREATE TABLE profiles (id TEXT PRIMARY KEY, name TEXT)');
    db.prepare('INSERT INTO profiles (id, name) VALUES (?, ?)').run('p-live', 'live-profile');
    db.close();
    return livePath;
  }

  it('нет маркера — ноль поведения, живой файл не тронут', async () => {
    const livePath = makeLive();
    const before = bufferOf(livePath).toString('hex');
    const result = await applyPendingRestore({ backupDir, liveDbPath: livePath, logger: silentLogger() });
    expect(result).toEqual({ applied: false, reason: null });
    expect(bufferOf(livePath).toString('hex')).toBe(before);
  });

  it('round-trip: staged применён, live = staged-данные, pre-restore = бывший live', async () => {
    const staged = stageValid();
    const livePath = makeLive();
    const before = bufferOf(livePath);
    const copyFn = async (from, to) => { fs.copyFileSync(from, to); };
    const result = await applyPendingRestore({ backupDir, liveDbPath: livePath, logger: silentLogger(), copyFn });

    expect(result.applied).toBe(true);
    expect(result.reason).toBe(null);
    // Live содержит данные staged, а не прежние.
    const live = new Database(livePath, { readonly: true });
    const rows = live.prepare('SELECT id FROM profiles ORDER BY id').all();
    live.close();
    expect(rows.map((r) => r.id)).toEqual(['p-1']);
    // Маркер съеден, staged удалён (переехал как live).
    expect(readRestoreMarker(backupDir)).toBe(null);
    expect(fs.existsSync(path.join(restoreDir, staged.staged))).toBe(false);
    // Pre-restore копия содержит бывший live.
    const pre = fs.readdirSync(backupDir).filter((f) => f.startsWith('pre-restore-') && f.endsWith('.db'));
    expect(pre).toHaveLength(1);
    expect(bufferOf(path.join(backupDir, pre[0])).equals(before)).toBe(true);
  });

  it('битый staged (порча после upload) — boot на живой, маркер съеден, staged цел', async () => {
    const staged = stageValid();
    const livePath = makeLive();
    const before = bufferOf(livePath).toString('hex');
    // Порча staged напрямую (как в тесте «поправить файл руками»).
    fs.writeFileSync(path.join(restoreDir, staged.staged), 'corrupted-by-hand');
    const result = await applyPendingRestore({ backupDir, liveDbPath: livePath, logger: silentLogger() });

    expect(result.applied).toBe(false);
    expect(result.reason).toBeTruthy();
    expect(readRestoreMarker(backupDir)).toBe(null);
    expect(fs.existsSync(path.join(restoreDir, staged.staged))).toBe(true);
    expect(bufferOf(livePath).toString('hex')).toBe(before);
  });

  it('verify staged fail — error-лог с причиной', async () => {
    const staged = stageValid();
    const livePath = makeLive();
    fs.writeFileSync(path.join(restoreDir, staged.staged), 'corrupted-by-hand');
    const errors = [];
    await applyPendingRestore({
      backupDir,
      liveDbPath: livePath,
      logger: { info: () => {}, warn: () => {}, error: (obj) => errors.push(obj) },
    });
    expect(errors).toHaveLength(1);
    expect(errors[0].reason).toBeTruthy();
  });

  it('сбой pre-restore копирования не блокирует замену (loud log)', async () => {
    const staged = stageValid();
    const livePath = makeLive();
    const errors = [];
    const copyFn = async () => { throw new Error('disk full'); };
    const result = await applyPendingRestore({
      backupDir,
      liveDbPath: livePath,
      logger: { info: () => {}, warn: () => {}, error: (obj) => errors.push(obj) },
      copyFn,
    });
    expect(result.applied).toBe(true);
    expect(errors.some((e) => e.err === 'disk full')).toBe(true);
    const live = new Database(livePath, { readonly: true });
    expect(live.prepare('SELECT COUNT(*) AS c FROM profiles').get().c).toBe(1);
    live.close();
  });

  it('cp-контур: staged с cp_users применяется', async () => {
    const src = path.join(tmpDir, 'cp.db');
    makeCpDb(src);
    stageUploadedBackup({ backupDir, buffer: bufferOf(src), appTables: CP_APP_TABLES });
    const livePath = path.join(tmpDir, 'control-plane.db');
    const db = new Database(livePath);
    db.exec('CREATE TABLE cp_users (user_id TEXT PRIMARY KEY)');
    db.close();
    const result = await applyPendingRestore({
      backupDir,
      liveDbPath: livePath,
      appTables: CP_APP_TABLES,
      logger: silentLogger(),
      copyFn: async (from, to) => { fs.copyFileSync(from, to); },
    });
    expect(result.applied).toBe(true);
    expect(readRestoreMarker(backupDir)).toBe(null);
  });
});

describe('sweepRestoreDir — retention (TASK §5 п.8)', () => {
  function ageFile(filePath, days) {
    const t = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    fs.utimesSync(filePath, t, t);
  }

  it('staged старше 7 дней удаляется, свежий цел', () => {
    const stale = path.join(restoreDir, 'staged-20200101_000000.db');
    fs.writeFileSync(stale, 'x');
    ageFile(stale, 8);
    const fresh = path.join(restoreDir, 'staged-20261014_000000.db');
    fs.writeFileSync(fresh, 'x');
    expect(sweepRestoreDir(backupDir)).toBe(1);
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
  });

  it('маркер старше 7 дней удаляется вместе со staged', () => {
    const stale = path.join(restoreDir, 'staged-20200101_000000.db');
    fs.writeFileSync(stale, 'x');
    ageFile(stale, 9);
    const marker = path.join(restoreDir, 'restore.json');
    fs.writeFileSync(marker, '{"filename":"staged-20200101_000000.db"}');
    ageFile(marker, 9);
    expect(sweepRestoreDir(backupDir)).toBe(2);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('retentionDays параметризуется', () => {
    const yesterday = path.join(restoreDir, 'staged-20261013_000000.db');
    fs.writeFileSync(yesterday, 'x');
    ageFile(yesterday, 2);
    expect(sweepRestoreDir(backupDir, 1)).toBe(1);
    expect(fs.existsSync(yesterday)).toBe(false);
  });

  it('чужие файлы в restore/ не трогаются', () => {
    const other = path.join(restoreDir, 'notes.txt');
    fs.writeFileSync(other, 'keep');
    ageFile(other, 30);
    expect(sweepRestoreDir(backupDir)).toBe(0);
    expect(fs.existsSync(other)).toBe(true);
  });

  it('нет каталога restore — 0, не падает', () => {
    const empty = path.join(tmpDir, 'no-restore');
    fs.mkdirSync(empty, { recursive: true });
    expect(sweepRestoreDir(empty)).toBe(0);
  });
});

describe('invalidRestoreInput — стабильный код ошибки', () => {
  it('носит код INVALID_RESTORE_INPUT', () => {
    expect(invalidRestoreInput('x').code).toBe('INVALID_RESTORE_INPUT');
  });
});
