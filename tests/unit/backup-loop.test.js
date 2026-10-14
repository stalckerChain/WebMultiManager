import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import os from 'os';

const backup = await vi.importActual('../../src/backup/index.js');
const {
  performBackup,
  cleanupOldBackups,
  getBackupDir,
  checkBackupIntegrity,
  writeSidecar,
  sidecarPathFor,
  startBackupLoop,
  DEFAULT_INTERVAL_MS,
  DEFAULT_RETENTION_DAYS,
} = backup;

let tmpDir, appDir, db, dbPath, backupDir;
let originalAppData, originalDataDir;

function createTestEnv() {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-loop-test-'));
  originalAppData = process.env.APPDATA;
  originalDataDir = process.env.MULTIMANAGER_DATA_DIR;
  const dataDir = path.join(tmpDir, 'test-data');
  process.env.MULTIMANAGER_DATA_DIR = dataDir;
  process.env.APPDATA = tmpDir;
  appDir = dataDir;
  fs.mkdirSync(appDir, { recursive: true });
  dbPath = path.join(appDir, 'app.db');
  db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE IF NOT EXISTS test (id INTEGER PRIMARY KEY, val TEXT)');
  db.prepare('INSERT INTO test (val) VALUES (?)').run('hello');
  backupDir = path.join(appDir, 'backups');
}

beforeEach(() => {
  createTestEnv();
});

afterEach(() => {
  if (db) {
    try { db.close(); } catch {}
  }
  if (originalDataDir === undefined) delete process.env.MULTIMANAGER_DATA_DIR;
  else process.env.MULTIMANAGER_DATA_DIR = originalDataDir;
  if (originalAppData === undefined) delete process.env.APPDATA;
  else process.env.APPDATA = originalAppData;
  if (tmpDir) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// --- verify + sidecar ---

describe('performBackup — verify и sidecar (WMM-20261014-05)', () => {
  it('возвращает integrity ok и создаёт sidecar с метаданными', async () => {
    const result = await performBackup(db, backupDir);
    expect(result.integrity).toBe('ok');
    expect(fs.existsSync(result.backupPath)).toBe(true);
    expect(fs.existsSync(result.sidecarPath)).toBe(true);

    const sidecar = JSON.parse(fs.readFileSync(result.sidecarPath, 'utf8'));
    expect(sidecar.integrity).toBe('ok');
    expect(sidecar.source).toBe(path.basename(result.backupPath));
    expect(sidecar.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(sidecar).toHaveProperty('version');
  });

  it('копия бэкапа читается и содержит данные на момент снапшота', async () => {
    const result = await performBackup(db, backupDir);
    const bdb = new Database(result.backupPath, { readonly: true });
    const row = bdb.prepare('SELECT val FROM test WHERE id = 1').get();
    expect(row.val).toBe('hello');
    bdb.close();
  });

  it('битый бэкап (integrity != ok) → throw и файл удалён', async () => {
    // Подменяем db.backup, чтобы он «успешно» записал мусор вместо БД.
    const fakeDb = { backup: async (p) => { fs.writeFileSync(p, 'not-a-sqlite-file'); } };
    await expect(performBackup(fakeDb, backupDir)).rejects.toThrow(/integrity_check/);
    const leftovers = fs.readdirSync(backupDir);
    expect(leftovers.filter((f) => f.endsWith('.db'))).toEqual([]);
  });

  it('каталог создаётся с правами 0700', async () => {
    const dir = path.join(tmpDir, 'fresh-backups');
    await performBackup(db, dir);
    expect((fs.statSync(dir).mode & 0o777).toString(8)).toBe('700');
  });

  it('коллизия имён в одну секунду разрешается суффиксом', async () => {
    const r1 = await performBackup(db, backupDir);
    const r2 = await performBackup(db, backupDir);
    expect(r2.backupPath).not.toBe(r1.backupPath);
  });
});

// --- checkBackupIntegrity / writeSidecar / sidecarPathFor ---

describe('checkBackupIntegrity / writeSidecar', () => {
  it('ok на валидном файле, текст ошибки на мусоре, сообщение при отсутствии', () => {
    const good = path.join(tmpDir, 'good.db');
    fs.writeFileSync(good, 'not-sqlite');
    expect(checkBackupIntegrity(good)).not.toBe('ok');
    expect(checkBackupIntegrity(path.join(tmpDir, 'missing.db'))).toBe('backup file missing');
  });

  it('writeSidecar пишет JSON рядом с .db', () => {
    const dbFile = path.join(tmpDir, 'app_20261014_000000.db');
    fs.writeFileSync(dbFile, '');
    const meta = writeSidecar(dbFile, { source: 'app.db', integrity: 'ok' });
    expect(sidecarPathFor(dbFile)).toBe(path.join(tmpDir, 'app_20261014_000000.sidecar.json'));
    const read = JSON.parse(fs.readFileSync(sidecarPathFor(dbFile), 'utf8'));
    expect(read.source).toBe('app.db');
    expect(read.integrity).toBe(meta.integrity);
  });
});

// --- retention ---

describe('cleanupOldBackups — параметризованный retention', () => {
  it('удаляет пары старше N дней, свежие и чужие целы', () => {
    fs.mkdirSync(backupDir, { recursive: true });
    const old = path.join(backupDir, 'app_20200101_120000.db');
    fs.writeFileSync(old, 'old');
    fs.writeFileSync(sidecarPathFor(old), '{}');
    const oldTime = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    fs.utimesSync(old, oldTime, oldTime);

    const recent = path.join(backupDir, 'app_20261014_120000.db');
    fs.writeFileSync(recent, 'recent');
    fs.writeFileSync(sidecarPathFor(recent), '{}');

    const other = path.join(backupDir, 'README.md');
    fs.writeFileSync(other, 'keep');

    cleanupOldBackups(backupDir, 7);
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(sidecarPathFor(old))).toBe(false);
    expect(fs.existsSync(recent)).toBe(true);
    expect(fs.existsSync(sidecarPathFor(recent))).toBe(true);
    expect(fs.existsSync(other)).toBe(true);
  });

  it('N параметризуется: 1 день удаляет вчерашний', () => {
    fs.mkdirSync(backupDir, { recursive: true });
    const yesterday = path.join(backupDir, 'app_20261013_120000.db');
    fs.writeFileSync(yesterday, 'y');
    const t = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    fs.utimesSync(yesterday, t, t);
    cleanupOldBackups(backupDir, 1);
    expect(fs.existsSync(yesterday)).toBe(false);
  });

  it('sidecar без .db-файла (сирота) не трогается — политика «пары по .db»', () => {
    fs.mkdirSync(backupDir, { recursive: true });
    const orphan = path.join(backupDir, 'app_20200101_000000.sidecar.json');
    fs.writeFileSync(orphan, '{}');
    const t = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    fs.utimesSync(orphan, t, t);
    cleanupOldBackups(backupDir, 7);
    expect(fs.existsSync(orphan)).toBe(true);
  });
});

// --- concurrent writes ---

describe('performBackup при конкурентных записях', () => {
  it('snapshot целостен, пока writer пишет', async () => {
    let writes = 0;
    const writer = setInterval(() => {
      try {
        db.prepare('INSERT INTO test (val) VALUES (?)').run(`w-${writes++}`);
      } catch { /* db may be closed */ }
    }, 1);

    const result = await performBackup(db, backupDir);
    clearInterval(writer);

    expect(result.integrity).toBe('ok');
    const bdb = new Database(result.backupPath, { readonly: true });
    const count = bdb.prepare('SELECT COUNT(*) AS c FROM test').pluck().get();
    expect(count).toBeGreaterThan(0);
    bdb.close();
  });
});

// --- loop ---

describe('startBackupLoop (WMM-20261014-05)', () => {
  beforeEach(() => {
    // Фейкаем только интервал и Date: better-sqlite3 `backup()` шагает через
    // реальный setImmediate — под полным fake-timers он не докручивается.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('по интервалу создаёт проверенный бэкап + sidecar', async () => {
    // Свежее соединение: afterEach закрывает общий db, и timer-тик на
    // мёртвом коннекте — артефакт теста, не поведения loop.
    const live = new Database(dbPath);
    const handle = startBackupLoop({ db: live, getBackupDir: () => backupDir, intervalMs: 60_000 });
    // Один тик + poll-until-present (review C): better-sqlite3 backup
    // шагает через РЕАЛЬНЫЙ setImmediate — под нагрузкой фиксированный
    // дренаж микрозадач может не успеть.
    await vi.advanceTimersByTimeAsync(60_000);
    for (let i = 0; i < 200; i++) {
      if (fs.readdirSync(backupDir).some((f) => f.endsWith('.sidecar.json'))) break;
      await Promise.resolve();
      await vi.runOnlyPendingTimersAsync();
    }
    const files = fs.readdirSync(backupDir);
    expect(files.some((f) => f.endsWith('.db'))).toBe(true);
    expect(files.some((f) => f.endsWith('.sidecar.json'))).toBe(true);
    handle.stop();
    live.close();
  });

  it('ошибка прогона → warn, следующий тик успешен', async () => {
    const warn = vi.fn();
    const log = { warn, info: vi.fn(), error: vi.fn() };
    let failNext = true;
    const fakeDb = {
      backup: async (p) => {
        if (failNext) { failNext = false; throw new Error('disk full'); }
        const real = new Database(dbPath);
        await real.backup(p);
        real.close();
      },
    };
    const handle = startBackupLoop({ db: fakeDb, getBackupDir: () => backupDir, intervalMs: 60_000, logger: log });

    await vi.advanceTimersByTimeAsync(60_000);
    await vi.runOnlyPendingTimersAsync();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('disk full'));

    await vi.advanceTimersByTimeAsync(60_000);
    await vi.runOnlyPendingTimersAsync();
    // WMM-20261014-07 review C: poll-until-present — реальный backup
    // второго тика шагает через настоящий setImmediate, который под
    // нагрузкой может не успеть за фиксированными runOnlyPendingTimers.
    for (let i = 0; i < 50; i++) {
      if (fs.readdirSync(backupDir).some((f) => f.endsWith('.db'))) break;
      await new Promise((r) => setImmediate(r));
    }
    expect(fs.readdirSync(backupDir).some((f) => f.endsWith('.db'))).toBe(true);
    handle.stop();
  });

  it('stop() → новых прогонов нет', async () => {
    const live = new Database(dbPath);
    const handle = startBackupLoop({ db: live, getBackupDir: () => backupDir, intervalMs: 60_000 });
    await vi.advanceTimersByTimeAsync(60_000);
    // WMM-20261014-07 review C: poll-until-present вместо фиксированных
    // 30 setImmediate — db.backup() шагает через РЕАЛЬНЫЙ setImmediate,
    // и под нагрузкой 30 дренажей может не хватить. Граница попыток —
    // страховка от вечного цикла.
    for (let i = 0; i < 200; i++) {
      const dbs = fs.readdirSync(backupDir).filter((f) => f.endsWith('.db'));
      if (dbs.length === 1 && fs.readdirSync(backupDir).some((f) => f.endsWith('.sidecar.json'))) break;
      await new Promise((r) => setImmediate(r));
    }
    const afterFirst = fs.readdirSync(backupDir).filter((f) => f.endsWith('.db')).length;
    expect(afterFirst).toBe(1);

    handle.stop();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    for (let i = 0; i < 5; i++) {
      await new Promise((r) => setImmediate(r));
    }
    const afterStop = fs.readdirSync(backupDir).filter((f) => f.endsWith('.db')).length;
    expect(afterStop).toBe(1);
    live.close();
  });

  it('таймер unref — процесс не висит из-за loop', () => {
    const setIntervalSpy = vi.spyOn(global, 'setInterval');
    const handle = startBackupLoop({ db, getBackupDir: () => backupDir, intervalMs: 60_000 });
    const timer = setIntervalSpy.mock.results[0].value;
    expect(typeof timer.unref).toBe('function');
    expect(timer.hasRef()).toBe(false);
    handle.stop();
    setIntervalSpy.mockRestore();
  });

  it('перекрытие: долгий прогон не ставится в очередь — тик скипается', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    let backupCalls = 0;
    // Искусственная «долгая» БД: без реального backup внутри, только гейт.
    // Иначе настоящий backup использует setImmediate, который fake-timers
    // не дренирует — и inFlight остаётся true навсегда.
    const slowDb = {
      backup: async () => {
        backupCalls++;
        await gate;
      },
    };
    const handle = startBackupLoop({ db: slowDb, getBackupDir: () => backupDir, intervalMs: 60_000 });

    await vi.advanceTimersByTimeAsync(60_000); // первый тик: в полёте
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(60_000); // второй тик: должен скипнуться
    await Promise.resolve();
    await Promise.resolve();
    expect(backupCalls).toBe(1);

    release();
    // Дождаться завершения in-flight runOnce, иначе inFlight=true.
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(60_000); // третий тик: новый прогон
    await Promise.resolve();
    await Promise.resolve();
    expect(backupCalls).toBe(2);
    handle.stop();
  });

  it('без db — fail-fast', () => {
    expect(() => startBackupLoop({})).toThrow(/db обязателен/);
  });

  it('дефолты: 24ч интервал, 7 дней retention', () => {
    expect(DEFAULT_INTERVAL_MS).toBe(24 * 60 * 60 * 1000);
    expect(DEFAULT_RETENTION_DAYS).toBe(7);
  });
});

// --- getBackupDir ---

describe('getBackupDir', () => {
  it('возвращает <appDir>/backups', () => {
    const dir = getBackupDir();
    expect(path.basename(dir)).toBe('backups');
  });
});
