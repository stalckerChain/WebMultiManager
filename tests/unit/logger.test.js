import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs';
import { createRequire } from 'module';

let logMod;
let appDir;
let origAppData;
let origDataDir;

beforeAll(() => {
  origAppData = process.env.APPDATA;
  origDataDir = process.env.MULTIMANAGER_DATA_DIR;
  appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-logtest-'));
  process.env.APPDATA = appDir;
  process.env.MULTIMANAGER_DATA_DIR = appDir;
  const require = createRequire(import.meta.url);
  logMod = require('../../src/logger');
});

afterAll(() => {
  // restore env before deleting own temp (don't delete worker shared dir)
  if (origDataDir === undefined) delete process.env.MULTIMANAGER_DATA_DIR;
  else process.env.MULTIMANAGER_DATA_DIR = origDataDir;
  if (origAppData === undefined) delete process.env.APPDATA;
  else process.env.APPDATA = origAppData;
  try { fs.rmSync(appDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('sanitizeLogName', () => {
  it('убирает символы, запрещённые в имени файла', () => {
    const bad = `ab<>:"/\\|?*${String.fromCharCode(1)}cd`;
    expect(logMod.sanitizeLogName(bad, 'fallback')).toBe('abcd');
  });

  it('убирает хвостовые точки и пробелы', () => {
    expect(logMod.sanitizeLogName('profile.  ', 'fallback')).toBe('profile');
  });

  it('ограничивает имя 100 символами', () => {
    const long = 'x'.repeat(150);
    const out = logMod.sanitizeLogName(long, 'fallback');
    expect(out.length).toBeLessThanOrEqual(100);
  });

  it('использует fallback при пустом результате', () => {
    expect(logMod.sanitizeLogName('<>:"/\\|?*', 'profile_p99')).toBe('profile_p99');
    expect(logMod.sanitizeLogName(null, 'profile_p99')).toBe('profile_p99');
  });
});

describe('resolveRunLogPath', () => {
  it('строит единый путь logs/runs/<run_id>/<safe_profile>.log', () => {
    const { dir, filePath, safeProfile } = logMod.resolveRunLogPath('run 1', 'my:profile', 'p1');
    expect(safeProfile).toBe('myprofile');
    expect(dir.endsWith(path.join('logs', 'runs', 'run 1'))).toBe(true);
    expect(filePath.endsWith(path.join('logs', 'runs', 'run 1', 'myprofile.log'))).toBe(true);
  });

  it('использует profile_<profile_id> как fallback для имени', () => {
    const { safeProfile } = logMod.resolveRunLogPath('r1', null, 'p1');
    expect(safeProfile).toBe('profile_p1');
  });
});

describe('appendRunStage', () => {
  it('записывает структурированную JSON-строку с этапом', () => {
    const file = path.join(appDir, 'stage-test.log');
    logMod.appendRunStage(file, 'python_spawn', { runId: 'r1', profileId: 'p1' });
    const content = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(content);
    expect(parsed.stage).toBe('python_spawn');
    expect(parsed.runId).toBe('r1');
    expect(parsed.profileId).toBe('p1');
    expect(typeof parsed.ts).toBe('string');
  });

  it('не бросает ошибку при отсутствии каталога', () => {
    expect(() => logMod.appendRunStage(path.join(appDir, 'missing', 'x.log'), 's', {})).not.toThrow();
  });
});

describe('cleanupLogs (WMM-20261216-02, перенос cleanupRunLogs)', () => {
  function makeRunDir(name, ageDays) {
    const dir = path.join(logMod.getRunLogsDir(), name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'p1.log'), 'x');
    const ts = new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000);
    fs.utimesSync(dir, ts, ts);
    return dir;
  }

  it('удаляет run-каталоги старше 30 дней (дефолтный days)', () => {
    logMod.cleanupLogs({ activeRunId: null, days: 30, maxBytes: 1024 * 1024 * 1024 });
    makeRunDir('old-run', 40);
    fs.mkdirSync(path.join(appDir, 'logs', 'runs', 'recent-keep'), { recursive: true });

    const result = logMod.cleanupLogs({ activeRunId: 'active-run', days: 30, maxBytes: 1024 * 1024 * 1024 });
    expect(result.removed).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(path.join(logMod.getRunLogsDir(), 'old-run'))).toBe(false);
  });

  it('не удаляет активный лог текущего run', () => {
    const activeDir = makeRunDir('active-run', 60);
    const result = logMod.cleanupLogs({ activeRunId: 'active-run', days: 30, maxBytes: 1024 * 1024 * 1024 });
    expect(result.removed).toBe(0);
    expect(result.skipped_active).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(activeDir)).toBe(true);
    fs.rmSync(activeDir, { recursive: true, force: true });
  });

  it('возвращает нули когда log root отсутствует', () => {
    fs.rmSync(path.join(appDir, 'logs'), { recursive: true, force: true });
    expect(logMod.cleanupLogs({ activeRunId: null, days: 30, maxBytes: 1024 * 1024 * 1024 }))
      .toEqual({ removed: 0, freed_bytes: 0, skipped_active: 0 });
  });
});