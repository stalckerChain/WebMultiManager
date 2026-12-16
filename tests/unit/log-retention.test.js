import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs';
import { createRequire } from 'module';

// WMM-20261216-02: пять инвариантов TS §23.4 на движке cleanupLogs (AC1).
// Харнесс — tests/unit/logger.test.js: временный log root через
// APPDATA/MULTIMANAGER_DATA_DIR, require CommonJS-модуля через createRequire.
// БД подменяется фейком (prepare().all() — активные исключения читаются из
// БД, D2), KV — фейковым configQueries (Map).

let logMod;
let appDir;
let logRoot;
let origAppData;
let origDataDir;

const DAY_MS = 24 * 60 * 60 * 1000;
const GIB = 1024 * 1024 * 1024;

beforeAll(() => {
  origAppData = process.env.APPDATA;
  origDataDir = process.env.MULTIMANAGER_DATA_DIR;
  appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-retentiontest-'));
  process.env.APPDATA = appDir;
  process.env.MULTIMANAGER_DATA_DIR = appDir;
  const require = createRequire(import.meta.url);
  logMod = require('../../src/logger');
  logRoot = logMod.getLogRoot();
});

afterAll(() => {
  if (origDataDir === undefined) delete process.env.MULTIMANAGER_DATA_DIR;
  else process.env.MULTIMANAGER_DATA_DIR = origDataDir;
  if (origAppData === undefined) delete process.env.APPDATA;
  else process.env.APPDATA = origAppData;
  try { fs.rmSync(appDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

beforeEach(() => {
  fs.rmSync(logRoot, { recursive: true, force: true });
  fs.mkdirSync(logRoot, { recursive: true });
});

/** Фейк БД: активные run'ы и профили из D2 (никакого SQL-движка). */
function fakeDb({ activeRuns = [], activeProfiles = [] } = {}) {
  return {
    prepare(sql) {
      return {
        all() {
          if (sql.includes('automation_runs_v1')) return activeRuns.map((id) => ({ id }));
          if (sql.includes('profiles')) return activeProfiles.map((id) => ({ id }));
          return [];
        },
      };
    },
  };
}

/** Фейк KV configQueries (паттерн db/queries createSystemConfigQueries). */
function fakeConfig() {
  const store = new Map();
  return {
    store,
    get: (k) => (store.has(k) ? store.get(k) : null),
    set: (k, v) => { store.set(k, String(v)); },
    delete: (k) => { store.delete(k); },
  };
}

function writeFile(rel, content, ageDays) {
  const full = path.join(logRoot, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  if (ageDays != null) {
    const ts = new Date(Date.now() - ageDays * DAY_MS);
    fs.utimesSync(full, ts, ts);
  }
  return full;
}

/**
 * Run-каталог как единица кандидата: mtime ставится и на файл, и на сам
 * каталог (кандидат — каталог, его mtime участвует в возрастной проверке).
 */
function makeRun(runId, content, ageDays) {
  const full = writeFile(path.join('runs', runId, 'p1.log'), content, ageDays);
  const ts = new Date(Date.now() - ageDays * DAY_MS);
  fs.utimesSync(path.dirname(full), ts, ts);
  return path.dirname(full);
}

function runCleanup(opts = {}) {
  return logMod.cleanupLogs({ days: 30, maxBytes: GIB, ...opts });
}

describe('Инвариант 1: активный run/профиль пропускаются (D2 — исключения из БД)', () => {
  it('non-terminal run и starting|running-профиль не удаляются, skipped_active фиксируется', () => {
    makeRun('active-run', 'old', 60);
    makeRun('dead-run', 'old', 60);
    writeFile('profile_active-prof.log', 'old', 60);
    writeFile('profile_dead.log', 'old', 60);

    const db = fakeDb({ activeRuns: ['active-run'], activeProfiles: ['active-prof'] });
    const result = runCleanup({ db });

    // Мёртвые — удалены.
    expect(fs.existsSync(path.join(logRoot, 'runs', 'dead-run'))).toBe(false);
    expect(fs.existsSync(path.join(logRoot, 'profile_dead.log'))).toBe(false);
    // Активные — живы, несмотря на возраст.
    expect(fs.existsSync(path.join(logRoot, 'runs', 'active-run'))).toBe(true);
    expect(fs.existsSync(path.join(logRoot, 'profile_active-prof.log'))).toBe(true);
    expect(result.skipped_active).toBe(2);
    expect(result.removed).toBe(2);
  });

  it('size-cap тоже не трогает активных (ни возраст, ни объём)', () => {
    makeRun('active-run', 'x'.repeat(500), 1);
    writeFile('profile_dead.log', 'x'.repeat(500), 1);

    const db = fakeDb({ activeRuns: ['active-run'] });
    // maxBytes мал: size-cap хотел бы удалить всё, но активный — вне зоны.
    const result = runCleanup({ db, maxBytes: 100 });

    expect(fs.existsSync(path.join(logRoot, 'runs', 'active-run'))).toBe(true);
    expect(result.skipped_active).toBe(1);
    expect(result.removed).toBe(1);
  });

  it('activeRunId-оверрайд работает и без БД (db: null)', () => {
    makeRun('override-run', 'old', 60);
    const result = runCleanup({ db: null, activeRunId: 'override-run' });
    expect(fs.existsSync(path.join(logRoot, 'runs', 'override-run'))).toBe(true);
    expect(result.skipped_active).toBe(1);
    expect(result.removed).toBe(0);
  });
});

describe('Инвариант 2: containment — не выходим из log root, не следуем symlink (D6)', () => {
  it('symlink-жертва снаружи переживает прогон; сам link не кандидат', () => {
    // Жертва ВНЕ log root, link в log root не проходит паттерны кандидатов.
    const victim = path.join(appDir, 'victim.txt');
    fs.writeFileSync(victim, 'precious');
    fs.symlinkSync(victim, path.join(logRoot, 'evil'));

    writeFile('profile_old.log', 'old', 60);
    const result = runCleanup();

    expect(fs.existsSync(victim)).toBe(true);
    expect(fs.readFileSync(victim, 'utf8')).toBe('precious');
    expect(fs.lstatSync(path.join(logRoot, 'evil')).isSymbolicLink()).toBe(true);
    expect(result.removed).toBe(1); // ушёл только профильный кандидат
  });

  it('symlink-замена profile-кандидата: не читается, цель цела', () => {
    const victim = path.join(appDir, 'victim2.txt');
    fs.writeFileSync(victim, 'target-data');
    // Имя проходит паттерн profile_*.log, но запись — symlink.
    fs.symlinkSync(victim, path.join(logRoot, 'profile_swap.log'));

    const result = runCleanup();

    expect(fs.existsSync(victim)).toBe(true);
    expect(fs.readFileSync(victim, 'utf8')).toBe('target-data');
    expect(result.removed).toBe(0);
    expect(result.freed_bytes).toBe(0);
  });

  it('symlink runs/ наружу: realpath-containment блокирует удаление жертв', () => {
    const outside = path.join(appDir, 'outside-runs');
    fs.mkdirSync(path.join(outside, 'old-run'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'old-run', 'p1.log'), 'outside-data');
    const ts = new Date(Date.now() - 60 * DAY_MS);
    fs.utimesSync(path.join(outside, 'old-run', 'p1.log'), ts, ts);
    fs.utimesSync(path.join(outside, 'old-run'), ts, ts);
    fs.symlinkSync(outside, path.join(logRoot, 'runs'));

    const result = runCleanup();

    // Ни один файл снаружи не удалён (realpath вне real(logRoot)).
    expect(fs.existsSync(path.join(outside, 'old-run', 'p1.log'))).toBe(true);
    expect(fs.readFileSync(path.join(outside, 'old-run', 'p1.log'), 'utf8')).toBe('outside-data');
    expect(result.removed).toBe(0);
    expect(result.freed_bytes).toBe(0);
  });
});

describe('Инвариант 3: freed_bytes = сумме stat-размеров удалённого', () => {
  it('профили и run-каталоги: freed_bytes сходится с реальным освобождением', () => {
    writeFile('profile_a.log', 'a'.repeat(100), 60);
    writeFile('profile_b.log', 'b'.repeat(200), 60);
    makeRun('old-run', 'c'.repeat(50), 60);

    const result = runCleanup();

    expect(result.removed).toBe(3);
    expect(result.freed_bytes).toBe(350);

    // Сверка с реальным освобождением: в log root не осталось кандидатов.
    const leftover = runCleanup();
    expect(leftover.removed).toBe(0);
    expect(leftover.freed_bytes).toBe(0);
    expect(fs.readdirSync(logRoot).filter((n) => /^profile_.*\.log$/.test(n))).toHaveLength(0);
  });

  it('freed_bytes считается по stat ДО rm: удаление упавшего файла не добавляет мусора', () => {
    const file = writeFile('profile_gone.log', 'g'.repeat(42), 60);
    fs.rmSync(file); // исчез между сбором и удалением — не должно упасть
    const result = runCleanup();
    expect(result.removed).toBe(0);
    expect(result.freed_bytes).toBe(0);
  });
});

describe('Инвариант 4: core.log* и profiles/ не изменяются', () => {
  it('core.log, core.log.1 и profiles/ со старыми mtime нетронуты', () => {
    // Все — старше 60 дней: возрастной проход обязан их игнорировать.
    writeFile('core.log', 'main log', 60);
    writeFile('core.log.1', 'rotated', 60);
    writeFile(path.join('profiles', 'nested.log'), 'nested', 60);
    writeFile('profile_old.log', 'old', 60);

    const result = runCleanup();

    expect(fs.existsSync(path.join(logRoot, 'core.log'))).toBe(true);
    expect(fs.existsSync(path.join(logRoot, 'core.log.1'))).toBe(true);
    expect(fs.existsSync(path.join(logRoot, 'profiles', 'nested.log'))).toBe(true);
    expect(fs.readFileSync(path.join(logRoot, 'core.log'), 'utf8')).toBe('main log');
    expect(result.removed).toBe(1); // только profile_old.log
  });
});

describe('Инвариант 5: возрастной отсеч + size-cap + KV-стамп log_cleanup_last', () => {
  it('возраст: старше days — удалён, свеже — жив', () => {
    writeFile('profile_stale.log', 'old', 40);
    writeFile('profile_fresh.log', 'new', 10);

    const result = runCleanup({ days: 30 });

    expect(fs.existsSync(path.join(logRoot, 'profile_stale.log'))).toBe(false);
    expect(fs.existsSync(path.join(logRoot, 'profile_fresh.log'))).toBe(true);
    expect(result.removed).toBe(1);
  });

  it('size-cap: сумма > maxBytes → самые старые вперёд, пока не влезли', () => {
    // Три свежих файла (возрастной проход молчит): 100 + 200 + 300 = 600.
    // Порядок удаления по mtime: c (3 дня) → b (2) → a (1).
    writeFile('profile_c.log', 'c'.repeat(300), 3);
    writeFile('profile_b.log', 'b'.repeat(200), 2);
    writeFile('profile_a.log', 'a'.repeat(100), 1);

    const result = runCleanup({ days: 3650, maxBytes: 250 });

    // Удалились два самых старых (300 + 200); остаток 100 ≤ 250.
    expect(fs.existsSync(path.join(logRoot, 'profile_c.log'))).toBe(false);
    expect(fs.existsSync(path.join(logRoot, 'profile_b.log'))).toBe(false);
    expect(fs.existsSync(path.join(logRoot, 'profile_a.log'))).toBe(true);
    expect(result.removed).toBe(2);
    expect(result.freed_bytes).toBe(500);
  });

  it('KV-стамп log_cleanup_last: {at, removed, freed_bytes} после прогона', () => {
    const configQueries = fakeConfig();
    writeFile('profile_old.log', 'old', 60);

    runCleanup({ configQueries });

    const raw = configQueries.get('log_cleanup_last');
    expect(typeof raw).toBe('string');
    const stamp = JSON.parse(raw);
    expect(Number.isNaN(Date.parse(stamp.at))).toBe(false);
    expect(stamp.removed).toBe(1);
    expect(stamp.freed_bytes).toBe(3);
  });

  it('readLogRetention: дефолты = старые константы, мусор в KV не ломает', () => {
    const empty = fakeConfig();
    expect(logMod.readLogRetention(empty)).toEqual({ days: 30, maxBytes: GIB });

    const garbage = fakeConfig();
    garbage.set('log_retention_days', 'abc');
    garbage.set('log_retention_max_bytes', '-5');
    expect(logMod.readLogRetention(garbage)).toEqual({ days: 30, maxBytes: GIB });

    const valid = fakeConfig();
    valid.set('log_retention_days', '7');
    valid.set('log_retention_max_bytes', '20971520');
    expect(logMod.readLogRetention(valid)).toEqual({ days: 7, maxBytes: 20971520 });

    expect(logMod.readLogRetention(null)).toEqual({ days: 30, maxBytes: GIB });
  });
});

describe('Отсутствие каталогов и ошибки чтения (per-entry try/catch)', () => {
  it('log root без runs/: профили обрабатываются, исключения нет', () => {
    fs.rmSync(path.join(logRoot, 'runs'), { recursive: true, force: true });
    writeFile('profile_old.log', 'old', 60);
    expect(() => runCleanup()).not.toThrow();
    expect(fs.existsSync(path.join(logRoot, 'profile_old.log'))).toBe(false);
  });

  it('нечитаемый runs/: прогон не прерывается, профили удаляются', () => {
    const runsDir = path.join(logRoot, 'runs');
    fs.mkdirSync(runsDir, { recursive: true });
    fs.writeFileSync(path.join(runsDir, 'x.log'), 'x');
    fs.chmodSync(runsDir, 0o000);
    writeFile('profile_old.log', 'old', 60);
    try {
      expect(() => runCleanup()).not.toThrow();
      expect(fs.existsSync(path.join(logRoot, 'profile_old.log'))).toBe(false);
    } finally {
      fs.chmodSync(runsDir, 0o755);
    }
  });

  it('log root отсутствует полностью: нули, без исключения', () => {
    fs.rmSync(logRoot, { recursive: true, force: true });
    expect(runCleanup()).toEqual({ removed: 0, freed_bytes: 0, skipped_active: 0 });
  });

  it('упавшая БД: исключение наверх (нет «тихого» удаления без актив-чтения)', () => {
    writeFile('profile_old.log', 'old', 60);
    const brokenDb = { prepare() { throw new Error('db closed'); } };
    expect(() => runCleanup({ db: brokenDb })).toThrow('db closed');
    // Файл не тронут: сбой случился ДО сбора/удаления.
    expect(fs.existsSync(path.join(logRoot, 'profile_old.log'))).toBe(true);
  });
});

describe('Луп очистки (FR4): getConf на каждом тике, stop()', () => {
  it('тик вызывает getConf каждый раз; stop() останавливает', async () => {
    const configQueries = fakeConfig();
    let confReads = 0;
    const getConf = () => {
      confReads++;
      return logMod.readLogRetention(configQueries);
    };
    const loop = logMod.startLogCleanupLoop({ intervalMs: 15, getConf, configQueries, logger: null });
    await new Promise((r) => setTimeout(r, 80));
    const readsDuringRun = confReads;
    expect(readsDuringRun).toBeGreaterThanOrEqual(2);
    loop.stop();
    await new Promise((r) => setTimeout(r, 50));
    expect(confReads).toBe(readsDuringRun); // тиков после stop() нет
    expect(logMod.isLogCleanupInProgress()).toBe(false);
  });
});
