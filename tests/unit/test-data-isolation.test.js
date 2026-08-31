import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { spawn, spawnSync } from 'child_process';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import treeKill from 'tree-kill';

import {
  TEST_DATA_DIR_PREFIX,
  isSafeTestDir,
  ensureTestDataDir,
  createTestDataDir,
  getTestDataDir,
  cleanupTestDataDir,
  restoreEnv,
} from '../helpers/test-data-dir.js';
import { getDataDir, getFallbackDataDir } from '../../src/core/data-dir.js';

const CHILD_TIMEOUT_MS = 10000;
const TEARDOWN_TIMEOUT_MS = 5000;

function killProcessTree(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) {
      resolve();
      return;
    }
    treeKill(child.pid, 'SIGKILL', () => resolve());
  });
}

function waitForChild(child, timeoutMs = CHILD_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    const finish = (code, signal = null, error = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, error, timedOut });
    };
    const timer = setTimeout(async () => {
      if (settled) return;
      timedOut = true;
      await killProcessTree(child);
      if (child.exitCode !== null) finish(child.exitCode, child.signalCode);
    }, timeoutMs);
    child.stdout?.on('data', (data) => { stdout += data; });
    child.stderr?.on('data', (data) => { stderr += data; });
    child.once('error', (error) => finish(null, null, error));
    child.once('exit', (code, signal) => { if (timedOut && code === null) return; });
    child.once('close', (code, signal) => finish(code, signal));
  });
}

async function runNodeChild(script, options = {}) {
  const child = spawn(process.execPath, options.args || ['-e', script], {
    env: options.env || process.env,
    cwd: options.cwd,
    stdio: 'pipe',
  });
  const result = await waitForChild(child, options.timeoutMs || CHILD_TIMEOUT_MS);
  if (result.timedOut) {
    result.stderr += `\nchild watchdog timed out after ${options.timeoutMs || CHILD_TIMEOUT_MS}ms`;
  }
  return { ...result, status: result.code };
}

async function runChildVitest(testCode, envOverrides = {}, cwd = null) {
  const tmpTestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-child-test-'));
  try {
    const testFile = path.join(tmpTestDir, 'child.test.js');
    fs.writeFileSync(testFile, testCode, 'utf8');
    const setupAbs = path.resolve('tests/setup/test-data-isolation.setup.js').replace(/\\/g, '/');
    const configContent = `export default { test: { include: ['**/*.test.js'], setupFiles: [${JSON.stringify(setupAbs)}], globals: true, environment: 'node' } };`;
    const configPath = path.join(tmpTestDir, 'vitest.config.js');
    fs.writeFileSync(configPath, configContent, 'utf8');
    const vitestBin = path.resolve('node_modules', 'vitest', 'vitest.mjs');
    const env = { ...process.env, ...envOverrides };
    if ('MULTIMANAGER_DATA_DIR' in envOverrides && envOverrides.MULTIMANAGER_DATA_DIR === undefined) delete env.MULTIMANAGER_DATA_DIR;
    if ('MULTIMANAGER_TEST_ISOLATION' in envOverrides && envOverrides.MULTIMANAGER_TEST_ISOLATION === undefined) delete env.MULTIMANAGER_TEST_ISOLATION;
    if ('VITEST' in envOverrides && envOverrides.VITEST === undefined) delete env.VITEST;
    return await runNodeChild('', {
      env,
      cwd: cwd ? path.resolve(cwd) : tmpTestDir,
      timeoutMs: CHILD_TIMEOUT_MS,
      args: [vitestBin, 'run', testFile, '--config', configPath, '--reporter', 'verbose'],
    });
  } finally {
    try { fs.rmSync(tmpTestDir, { recursive: true, force: true }); } catch {}
  }
}

function computeFallbackForEnv(envRoot) {
  const saved = {
    APPDATA: process.env.APPDATA,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    MULTIMANAGER_DATA_DIR: process.env.MULTIMANAGER_DATA_DIR,
  };
  process.env.APPDATA = envRoot;
  process.env.HOME = envRoot;
  process.env.USERPROFILE = envRoot;
  delete process.env.MULTIMANAGER_DATA_DIR;
  let fallback;
  try {
    fallback = getFallbackDataDir();
  } finally {
    if (saved.APPDATA === undefined) delete process.env.APPDATA; else process.env.APPDATA = saved.APPDATA;
    if (saved.HOME === undefined) delete process.env.HOME; else process.env.HOME = saved.HOME;
    if (saved.USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = saved.USERPROFILE;
    if (saved.MULTIMANAGER_DATA_DIR === undefined) delete process.env.MULTIMANAGER_DATA_DIR; else process.env.MULTIMANAGER_DATA_DIR = saved.MULTIMANAGER_DATA_DIR;
  }
  return fallback;
}

describe('test-data-dir helper', () => {
  let savedEnv;
  let savedMarker;
  let dirsToCleanup = [];

  beforeEach(() => {
    savedEnv = process.env.MULTIMANAGER_DATA_DIR;
    savedMarker = process.env.MULTIMANAGER_TEST_ISOLATION;
  });

  afterEach(() => {
    if (savedEnv === undefined) delete process.env.MULTIMANAGER_DATA_DIR;
    else process.env.MULTIMANAGER_DATA_DIR = savedEnv;
    if (savedMarker === undefined) delete process.env.MULTIMANAGER_TEST_ISOLATION;
    else process.env.MULTIMANAGER_TEST_ISOLATION = savedMarker;
    for (const d of dirsToCleanup) {
      try { cleanupTestDataDir(d); } catch {}
      try { if (fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true }); } catch {}
    }
    dirsToCleanup = [];
  });

  it('создаёт абсолютный уникальный каталог внутри os.tmpdir()', () => {
    const dir = createTestDataDir();
    dirsToCleanup.push(dir);
    expect(path.isAbsolute(dir)).toBe(true);
    expect(dir).toBe(path.resolve(dir));
    const tmp = path.resolve(os.tmpdir());
    expect(dir.startsWith(tmp + path.sep)).toBe(true);
    expect(path.basename(dir).startsWith(TEST_DATA_DIR_PREFIX)).toBe(true);
    expect(fs.existsSync(dir)).toBe(true);
  });

  it('два вызова не получают одинаковый путь', () => {
    const a = createTestDataDir();
    const b = createTestDataDir();
    dirsToCleanup.push(a, b);
    expect(a).not.toBe(b);
    expect(path.basename(a)).not.toBe(path.basename(b));
  });

  it('устанавливает MULTIMANAGER_DATA_DIR до инициализации БД', () => {
    const dir = ensureTestDataDir();
    expect(process.env.MULTIMANAGER_DATA_DIR).toBe(dir);
    expect(isSafeTestDir(dir)).toBe(true);
    const dbPath = path.join(getDataDir(), 'app.db');
    expect(dbPath.startsWith(dir)).toBe(true);
  });

  it('восстанавливает исходное значение env через restoreEnv() - заданное значение', () => {
    const helperAbs = path.resolve('tests/helpers/test-data-dir.js').replace(/\\/g, '/');
    const customDir = fs.mkdtempSync(path.join(os.tmpdir(), TEST_DATA_DIR_PREFIX));
    dirsToCleanup.push(customDir);
    const script = `
      const helper = require('${helperAbs}');
      const fs = require('fs');
      const customDir = '${customDir.replace(/\\/g, '\\\\')}';
      process.env.MULTIMANAGER_DATA_DIR = customDir;
      process.env.MULTIMANAGER_TEST_ISOLATION = '1';
      const newDir = helper.ensureTestDataDir();
      if (newDir === customDir) { console.error('should create new, not reuse custom'); process.exit(1); }
      if (process.env.MULTIMANAGER_DATA_DIR !== newDir) { console.error('env not set to newDir'); process.exit(1); }
      helper.restoreEnv();
      if (process.env.MULTIMANAGER_DATA_DIR !== customDir) { console.error('restore failed', process.env.MULTIMANAGER_DATA_DIR, customDir); process.exit(1); }
      if (process.env.MULTIMANAGER_TEST_ISOLATION !== '1') { console.error('marker restore failed'); process.exit(1); }
      try { helper.cleanupTestDataDir(newDir); } catch {}
      try { if (require('fs').existsSync(newDir)) require('fs').rmSync(newDir, {recursive:true,force:true}); } catch {}
      if (!fs.existsSync(customDir)) { console.error('customDir should not be deleted'); process.exit(1); }
      console.log('ok');
    `;
    const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, env: { ...process.env } });
    if (result.status !== 0) { console.error(result.stdout); console.error(result.stderr); }
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('ok');
    // Parent not affected
    expect(process.env.MULTIMANAGER_DATA_DIR).not.toBe(customDir);
    try { if (fs.existsSync(customDir)) fs.rmSync(customDir, { recursive: true, force: true }); } catch {}
    // Re-ensure bootstrap still intact
    expect(isSafeTestDir(process.env.MULTIMANAGER_DATA_DIR)).toBe(true);
  });

  it('восстанавливает исходное отсутствие env через restoreEnv()', () => {
    const helperAbs = path.resolve('tests/helpers/test-data-dir.js').replace(/\\/g, '/');
    const script = `
      const helper = require('${helperAbs}');
      delete process.env.MULTIMANAGER_DATA_DIR;
      delete process.env.MULTIMANAGER_TEST_ISOLATION;
      const newDir = helper.ensureTestDataDir();
      if (!process.env.MULTIMANAGER_DATA_DIR) { console.error('env not set'); process.exit(1); }
      if (process.env.MULTIMANAGER_TEST_ISOLATION !== '1') { console.error('marker not set'); process.exit(1); }
      helper.restoreEnv();
      if (process.env.MULTIMANAGER_DATA_DIR !== undefined) { console.error('should be undefined after restore', process.env.MULTIMANAGER_DATA_DIR); process.exit(1); }
      if (process.env.MULTIMANAGER_TEST_ISOLATION !== undefined) { console.error('marker should be undefined'); process.exit(1); }
      try { helper.cleanupTestDataDir(newDir); } catch {}
      try { if (require('fs').existsSync(newDir)) require('fs').rmSync(newDir, {recursive:true,force:true}); } catch {}
      console.log('ok');
    `;
    const childEnv = { ...process.env };
    delete childEnv.MULTIMANAGER_DATA_DIR;
    delete childEnv.MULTIMANAGER_TEST_ISOLATION;
    const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, env: childEnv });
    if (result.status !== 0) { console.error(result.stdout); console.error(result.stderr); }
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('ok');
  });

  it('восстанавливает после ветки reuse текущего worker-owned directory', () => {
    const helperAbs = path.resolve('tests/helpers/test-data-dir.js').replace(/\\/g, '/');
    const script = `
      const helper = require('${helperAbs}');
      const first = helper.ensureTestDataDir();
      const second = helper.ensureTestDataDir();
      if (first !== second) { console.error('reuse failed', first, second); process.exit(1); }
      helper.restoreEnv();
      const third = helper.ensureTestDataDir();
      if (third === first) { console.error('should create new after restore', third, first); process.exit(1); }
      // Cleanup
      try { helper.cleanupTestDataDir(third); } catch {}
      try { if (require('fs').existsSync(third)) require('fs').rmSync(third, {recursive:true,force:true}); } catch {}
      // Restore will be done by child exit, but we need to check that first was not leaked
      // First was already cleaned by restore? Actually restore does not delete, just restores env, so first still exists but not owned? We need to clean first as well
      try { helper.cleanupTestDataDir(first); } catch {}
      try { if (require('fs').existsSync(first)) require('fs').rmSync(first, {recursive:true,force:true}); } catch {}
      console.log('ok');
    `;
    const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS });
    if (result.status !== 0) { console.error(result.stdout); console.error(result.stderr); }
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('ok');
  });

  it('cleanup идемпотентен - точный результат', () => {
    const dir = createTestDataDir();
    expect(fs.existsSync(dir)).toBe(true);
    const r1 = cleanupTestDataDir(dir);
    expect(r1).toEqual({ cleaned: true });
    expect(fs.existsSync(dir)).toBe(false);
    const r2 = cleanupTestDataDir(dir);
    expect(r2).toEqual({ cleaned: false, reason: 'no dir' });
    // isSafe still true but dir doesn't exist, so reason no dir, not unsafe
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('cleanup отказывается удалять путь вне системного temp или без ожидаемого prefix', () => {
    const unsafe1 = path.join(os.tmpdir(), 'not-mm-prefix-123');
    fs.mkdirSync(unsafe1, { recursive: true });
    dirsToCleanup.push(unsafe1);
    const r1 = cleanupTestDataDir(unsafe1);
    expect(r1).toEqual({ cleaned: false, reason: 'unsafe' });
    expect(fs.existsSync(unsafe1)).toBe(true);

    const unsafe2 = path.resolve('/tmp/evil');
    const r2 = cleanupTestDataDir(unsafe2);
    expect(r2.cleaned).toBe(false);
    expect(r2.reason).toBe('unsafe');

    const unsafe3 = path.join(os.tmpdir(), 'mm-test-..', '..', 'escape');
    const r3 = cleanupTestDataDir(unsafe3);
    expect(r3.cleaned).toBe(false);
  });
});

describe('isolation: sentinel DB remains unchanged after child test process', () => {
  it('fake user data dir с sentinel остаётся неизменным после дочернего vitest run', async () => {
    const fakeEnvRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-sentinel-env-'));
    const fallbackDir = computeFallbackForEnv(fakeEnvRoot);
    fs.mkdirSync(fallbackDir, { recursive: true });
    const sentinelDbPath = path.join(fallbackDir, 'app.db');
    let sentinelProfileId;
    let sentinelProxyId;
    let sentinelBeforeProfile;
    let sentinelBeforeProxy;
    let sentinelBeforeConfig;
    {
      const db = new Database(sentinelDbPath);
      db.pragma('journal_mode = WAL');
      const { createTables } = require('../../src/db/schema.js');
      createTables(db);
      const { createProxyQueries, createProfileQueries } = require('../../src/db/queries.js');
      const proxyQ = createProxyQueries(db);
      const proxy = proxyQ.create({ type: 'socks5', host: 'sentinel.proxy.example', port: 1080, username: 'sentinel_user', password: 'sentinel_pass' });
      sentinelProxyId = proxy.id;
      const pq = createProfileQueries(db);
      const profile = pq.create({
        name: 'Sentinel Profile',
        platform: 'windows',
        fingerprint_seed: 'sentinel-seed-123',
        user_agent: 'Mozilla/5.0 Sentinel',
        screen_resolution: '1920x1080',
        hardware_cores: 8,
        hardware_memory: 16,
        proxy_id: sentinelProxyId,
      });
      sentinelProfileId = profile.id;
      db.prepare("INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)").run('sentinel_key', 'sentinel_value');
      try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch {}
      sentinelBeforeProfile = JSON.stringify(db.prepare('SELECT * FROM profiles WHERE id = ?').get(sentinelProfileId));
      sentinelBeforeProxy = JSON.stringify(db.prepare('SELECT * FROM proxies WHERE id = ?').get(sentinelProxyId));
      sentinelBeforeConfig = db.prepare("SELECT value FROM system_config WHERE key = ?").get('sentinel_key').value;
      db.close();
    }

    const beforeContent = fs.readFileSync(sentinelDbPath);
    const beforeWalExists = fs.existsSync(sentinelDbPath + '-wal');
    const beforeWalContent = beforeWalExists ? fs.readFileSync(sentinelDbPath + '-wal') : null;

    const dataDirAbs = path.resolve('src/core/data-dir.js').replace(/\\/g, '\\\\');
    const loggerAbs = path.resolve('src/logger/index.js').replace(/\\/g, '\\\\');
    const dbAbs = path.resolve('src/db/index.js').replace(/\\/g, '\\\\');
    const queriesAbs = path.resolve('src/db/queries.js').replace(/\\/g, '\\\\');
    const childCode = `
      import { describe, it, expect } from 'vitest';
      import fs from 'fs';
      import path from 'path';
      import { createRequire } from 'module';
      const require = createRequire(import.meta.url);
      const { getDataDir } = require('${dataDirAbs}');
      const { getExtensionsDir } = require('${path.resolve('src/core/extensions-path.js').replace(/\\/g, '\\\\')}');
      const { logger } = require('${loggerAbs}');
      describe('child isolation', () => {
        it('creates profile in isolated dir', () => {
          const dir = getDataDir();
          if (!dir.includes('mm-test-')) throw new Error('not isolated: ' + dir);
          if (dir.includes('sentinel')) throw new Error('leaked to sentinel: ' + dir);
          const { initDatabase } = require('${dbAbs}');
          const db = initDatabase();
          logger.info('isolated child logger');
          const extensionsDir = getExtensionsDir();
          if (!extensionsDir.startsWith(dir + path.sep)) throw new Error('extensions escaped data dir');
          fs.mkdirSync(extensionsDir, { recursive: true });
          fs.writeFileSync(path.join(extensionsDir, 'safe-extension.marker'), 'isolated');
          // Verify not using fallback by checking dir is not fallback
          const { getFallbackDataDir } = require('${dataDirAbs}');
          const fallback = getFallbackDataDir();
          if (dir === fallback) throw new Error('uses fallback');
          db.prepare("INSERT OR REPLACE INTO system_config (key, value) VALUES (?, ?)").run('child_key', 'child_value');
          const { createProfileQueries } = require('${queriesAbs}');
          const pq = createProfileQueries(db);
          pq.create({
            name: 'Child Profile',
            platform: 'windows',
            fingerprint_seed: 'child-seed',
            user_agent: 'Mozilla/5.0',
            screen_resolution: '1920x1080',
            hardware_cores: 4,
            hardware_memory: 8,
          });
          const artifact = path.join(dir, 'test-artifact.txt');
          fs.writeFileSync(artifact, 'child-artifact');
          if (!fs.existsSync(artifact)) throw new Error('artifact not created');
          const extArtifact = path.join(dir, 'extensions', 'test-ext');
          fs.mkdirSync(extArtifact, { recursive: true });
          fs.writeFileSync(path.join(extArtifact, 'manifest.json'), '{}');
        });
      });
    `;

    const envOverrides = {
      APPDATA: fakeEnvRoot,
      HOME: fakeEnvRoot,
      USERPROFILE: fakeEnvRoot,
      MULTIMANAGER_DATA_DIR: undefined,
      MULTIMANAGER_TEST_ISOLATION: undefined,
    };
    const result = await runChildVitest(childCode, envOverrides);

    if (result.status !== 0) {
      console.error('child stdout', result.stdout);
      console.error('child stderr', result.stderr);
    }
    expect(result.status).toBe(0);

    {
      const db = new Database(sentinelDbPath);
      const row = db.prepare('SELECT * FROM profiles WHERE id = ?').get(sentinelProfileId);
      expect(JSON.stringify(row)).toBe(sentinelBeforeProfile);
      const proxyRow = db.prepare('SELECT * FROM proxies WHERE id = ?').get(sentinelProxyId);
      expect(JSON.stringify(proxyRow)).toBe(sentinelBeforeProxy);
      const profiles = db.prepare('SELECT * FROM profiles').all();
      expect(profiles.length).toBe(1);
      expect(profiles[0].name).toBe('Sentinel Profile');
      expect(profiles[0].proxy_id).toBe(sentinelProxyId);
      const cfg = db.prepare("SELECT value FROM system_config WHERE key = ?").get('sentinel_key');
      expect(cfg.value).toBe(sentinelBeforeConfig);
      const childCfg = db.prepare("SELECT value FROM system_config WHERE key = ?").get('child_key');
      expect(childCfg).toBeUndefined();
      const childProfile = db.prepare("SELECT * FROM profiles WHERE name = ?").get('Child Profile');
      expect(childProfile).toBeUndefined();
      db.close();
    }

    const afterContent = fs.readFileSync(sentinelDbPath);
    expect(afterContent.equals(beforeContent)).toBe(true);
    expect(fs.existsSync(path.join(fallbackDir, 'test-artifact.txt'))).toBe(false);
    expect(fs.existsSync(path.join(fallbackDir, 'extensions', 'test-ext', 'manifest.json'))).toBe(false);
    const walPath = sentinelDbPath + '-wal';
    const shmPath = sentinelDbPath + '-shm';
    if (fs.existsSync(walPath)) {
      const walStat = fs.statSync(walPath);
      expect(walStat.size).toBeLessThan(1024 * 1024);
      if (beforeWalExists) {
        // WAL should not have child data; size similar or smaller after checkpoint
        expect(walStat.size).toBeLessThanOrEqual(beforeWalContent.length + 1024);
      }
    }
    // Ensure no logs or extra files were created in fallback root that would indicate bootstrap leakage
    // The fallback root should only contain app.db and maybe wal/shm, not logs/core.log from test
    const fallbackContents = fs.readdirSync(fallbackDir);
    expect(fallbackContents).toContain('app.db');
    // Should not contain logs from child (child logs go to its own temp)
    expect(fallbackContents).not.toContain('logs');

    try { fs.rmSync(fakeEnvRoot, { recursive: true, force: true }); } catch {}
  }, 20000);
});

describe('fail-safe early guard (before logger side effects)', () => {
  it('test marker без override не создаёт файлы в fallback root', async () => {
    const fakeEnvRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-fallback-guard-'));
    let fallbackDir;
    {
      const saved = { APPDATA: process.env.APPDATA, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
      process.env.APPDATA = fakeEnvRoot;
      process.env.HOME = fakeEnvRoot;
      process.env.USERPROFILE = fakeEnvRoot;
      fallbackDir = getFallbackDataDir();
      if (saved.APPDATA === undefined) delete process.env.APPDATA; else process.env.APPDATA = saved.APPDATA;
      if (saved.HOME === undefined) delete process.env.HOME; else process.env.HOME = saved.HOME;
      if (saved.USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = saved.USERPROFILE;
    }
    // Snapshot before
    const beforeExists = fs.existsSync(fallbackDir);
    const beforeFiles = beforeExists ? fs.readdirSync(fakeEnvRoot) : [];

    const script = `
      process.env.VITEST = '1';
      process.env.MULTIMANAGER_TEST_ISOLATION = '1';
      delete process.env.MULTIMANAGER_DATA_DIR;
      process.env.APPDATA = '${fakeEnvRoot.replace(/\\/g, '\\\\')}';
      process.env.HOME = '${fakeEnvRoot.replace(/\\/g, '\\\\')}';
      process.env.USERPROFILE = '${fakeEnvRoot.replace(/\\/g, '\\\\')}';
      try {
        const { initDatabase } = require('./src/db/index.js');
        initDatabase();
        console.error('should have thrown');
        process.exit(1);
      } catch(e) {
        if (!/MULTIMANAGER_DATA_DIR/.test(e.message)) { console.error('wrong error', e.message); process.exit(1); }
        process.exit(0);
      }
    `;
    const res = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, env: { ...process.env, VITEST: '1', MULTIMANAGER_TEST_ISOLATION: '1', APPDATA: fakeEnvRoot, HOME: fakeEnvRoot, USERPROFILE: fakeEnvRoot } });
    // Clean up env deletion for spawnSync env
    delete res.env;
    expect(res.status).toBe(0);
    // Verify no files were created in fallback root
    const afterFiles = fs.existsSync(fakeEnvRoot) ? fs.readdirSync(fakeEnvRoot) : [];
    // No MultiManager dir should have been created, or if it existed, it should not contain logs/app.db
    if (fs.existsSync(fallbackDir)) {
      const fallbackContents = fs.readdirSync(fallbackDir);
      expect(fallbackContents).not.toContain('app.db');
      expect(fallbackContents).not.toContain('logs');
      expect(fallbackContents).not.toContain('core.log');
      const walExists = fs.existsSync(path.join(fallbackDir, 'app.db-wal'));
      const shmExists = fs.existsSync(path.join(fallbackDir, 'app.db-shm'));
      expect(walExists).toBe(false);
      expect(shmExists).toBe(false);
    } else {
      // No fallback dir created at all – ideal
      expect(fs.existsSync(fallbackDir)).toBe(false);
    }
    try { fs.rmSync(fakeEnvRoot, { recursive: true, force: true }); } catch {}
  });

  it('прямой импорт logger без override завершается до создания fallback root', async () => {
    const fakeEnvRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-logger-guard-'));
    try {
      const loggerAbs = path.resolve('src/logger/index.js').replace(/\\/g, '\\\\');
      const script = `
        process.env.VITEST = '1';
        process.env.MULTIMANAGER_TEST_ISOLATION = '1';
        delete process.env.MULTIMANAGER_DATA_DIR;
        process.env.APPDATA = '${fakeEnvRoot.replace(/\\/g, '\\\\')}';
        process.env.HOME = '${fakeEnvRoot.replace(/\\/g, '\\\\')}';
        process.env.USERPROFILE = '${fakeEnvRoot.replace(/\\/g, '\\\\')}';
        try { require('${loggerAbs}'); process.exit(1); }
        catch (error) { if (!/MULTIMANAGER_DATA_DIR/.test(error.message)) process.exit(2); }
      `;
      const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS });
      expect(result.status).toBe(0);
      expect(fs.existsSync(path.join(fakeEnvRoot, 'MultiManager'))).toBe(false);
    } finally { fs.rmSync(fakeEnvRoot, { recursive: true, force: true }); }
  });

  it('импорт extensions без override завершается до создания fallback root', async () => {
    const fakeEnvRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-extensions-guard-'));
    try {
      const extensionsAbs = path.resolve('src/core/extensions-path.js').replace(/\\/g, '\\\\');
      const script = `
        process.env.VITEST = '1';
        process.env.MULTIMANAGER_TEST_ISOLATION = '1';
        delete process.env.MULTIMANAGER_DATA_DIR;
        process.env.APPDATA = '${fakeEnvRoot.replace(/\\/g, '\\\\')}';
        process.env.HOME = '${fakeEnvRoot.replace(/\\/g, '\\\\')}';
        process.env.USERPROFILE = '${fakeEnvRoot.replace(/\\/g, '\\\\')}';
        try { require('${extensionsAbs}').getExtensionsDir(); process.exit(1); }
        catch (error) { if (!/MULTIMANAGER_DATA_DIR/.test(error.message)) process.exit(2); }
      `;
      const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS });
      expect(result.status).toBe(0);
      expect(fs.existsSync(path.join(fakeEnvRoot, 'MultiManager'))).toBe(false);
    } finally { fs.rmSync(fakeEnvRoot, { recursive: true, force: true }); }
  });
});

describe('fail-safe', () => {
  it('test marker + отсутствующий MULTIMANAGER_DATA_DIR -> initDatabase бросает', () => {
    const script = `
      process.env.VITEST = '1';
      process.env.MULTIMANAGER_TEST_ISOLATION = '1';
      delete process.env.MULTIMANAGER_DATA_DIR;
      process.env.APPDATA = '${os.tmpdir().replace(/\\/g, '\\\\')}';
      try {
        const { initDatabase } = require('./src/db/index.js');
        initDatabase();
        console.error('should have thrown');
        process.exit(1);
      } catch(e) {
        if (!/MULTIMANAGER_DATA_DIR/.test(e.message)) { console.error(e.message); process.exit(1); }
        process.exit(0);
      }
    `;
    const res = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, env: { ...process.env, VITEST: '1', MULTIMANAGER_TEST_ISOLATION: '1' } });
    expect(res.status).toBe(0);
  });

  it('test marker + относительный override -> ошибка', () => {
    const script = `
      process.env.VITEST = '1';
      process.env.MULTIMANAGER_TEST_ISOLATION = '1';
      process.env.MULTIMANAGER_DATA_DIR = 'relative/path';
      try {
        const { initDatabase } = require('./src/db/index.js');
        initDatabase();
        console.error('should have thrown');
        process.exit(1);
      } catch(e) {
        if (!/absolute/.test(e.message)) { console.error(e.message); process.exit(1); }
        process.exit(0);
      }
    `;
    const res = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, env: { ...process.env, VITEST: '1', MULTIMANAGER_TEST_ISOLATION: '1', MULTIMANAGER_DATA_DIR: 'relative/path' } });
    expect(res.status).toBe(0);
  });

  it('test marker + override к fallback user path -> ошибка', () => {
    const fakeEnvRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-fallback-'));
    let fallbackDir;
    {
      const saved = { APPDATA: process.env.APPDATA, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
      process.env.APPDATA = fakeEnvRoot;
      process.env.HOME = fakeEnvRoot;
      process.env.USERPROFILE = fakeEnvRoot;
      fallbackDir = getFallbackDataDir();
      if (saved.APPDATA === undefined) delete process.env.APPDATA; else process.env.APPDATA = saved.APPDATA;
      if (saved.HOME === undefined) delete process.env.HOME; else process.env.HOME = saved.HOME;
      if (saved.USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = saved.USERPROFILE;
    }
    const script = `
      process.env.VITEST = '1';
      process.env.MULTIMANAGER_TEST_ISOLATION = '1';
      process.env.MULTIMANAGER_DATA_DIR = '${fallbackDir.replace(/\\/g, '\\\\')}';
      process.env.APPDATA = '${fakeEnvRoot.replace(/\\/g, '\\\\')}';
      process.env.HOME = '${fakeEnvRoot.replace(/\\/g, '\\\\')}';
      process.env.USERPROFILE = '${fakeEnvRoot.replace(/\\/g, '\\\\')}';
      try {
        const { initDatabase } = require('./src/db/index.js');
        initDatabase();
        console.error('should have thrown');
        process.exit(1);
      } catch(e) {
        if (!/production fallback|overwrite user data/.test(e.message)) { console.error(e.message); process.exit(1); }
        process.exit(0);
      }
    `;
    const res = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, env: { ...process.env, VITEST: '1', MULTIMANAGER_TEST_ISOLATION: '1', MULTIMANAGER_DATA_DIR: fallbackDir, APPDATA: fakeEnvRoot, HOME: fakeEnvRoot, USERPROFILE: fakeEnvRoot } });
    expect(res.status).toBe(0);
    try { fs.rmSync(fakeEnvRoot, { recursive: true, force: true }); } catch {}
  });

  it('test marker + безопасный абсолютный temp path -> БД создаётся', () => {
    const safe = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-'));
    const script = `
      process.env.VITEST = '1';
      process.env.MULTIMANAGER_TEST_ISOLATION = '1';
      process.env.MULTIMANAGER_DATA_DIR = '${safe.replace(/\\/g, '\\\\')}';
      const { initDatabase, closeDatabase, getDbPath } = require('./src/db/index.js');
      const db = initDatabase();
      if (!db) { console.error('db not created'); process.exit(1); }
      const dbPath = getDbPath();
      if (!dbPath.includes('mm-test-')) { console.error('dbPath not in temp', dbPath); process.exit(1); }
      if (dbPath !== '${path.join(safe, 'app.db').replace(/\\/g, '\\\\')}') { console.error('dbPath mismatch', dbPath); process.exit(1); }
      if (!require('fs').existsSync(dbPath)) { console.error('db file not exists'); process.exit(1); }
      closeDatabase();
      console.log('ok');
    `;
    const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, env: { ...process.env, VITEST: '1', MULTIMANAGER_TEST_ISOLATION: '1', MULTIMANAGER_DATA_DIR: safe } });
    expect(result.status).toBe(0);
    try { fs.rmSync(safe, { recursive: true, force: true }); } catch {}
  }, 15000);

  it('без test marker production fallback остаётся прежним', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-prod-fallback-'));
    const script = `
      delete process.env.VITEST;
      delete process.env.MULTIMANAGER_TEST_ISOLATION;
      delete process.env.MULTIMANAGER_DATA_DIR;
      process.env.APPDATA = '${tmp.replace(/\\/g, '\\\\')}';
      const { getDataDir } = require('./src/core/data-dir.js');
      const dir = getDataDir();
      if (!dir.includes('MultiManager')) process.exit(1);
      console.log(dir);
    `;
    const res = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('MultiManager');
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  });
});

describe('ownership: inherited temp dir not reused', () => {
  it('child с унаследованным mm-test-* выбирает другой каталог и не удаляет parent', async () => {
    const parentDir = ensureTestDataDir();
    expect(isSafeTestDir(parentDir)).toBe(true);
    expect(fs.existsSync(parentDir)).toBe(true);
    // Create a marker file in parent to detect deletion
    const parentMarker = path.join(parentDir, 'parent-marker.txt');
    fs.writeFileSync(parentMarker, 'parent');
    const inherited = parentDir;

    const dataDirAbs = path.resolve('src/core/data-dir.js').replace(/\\/g, '\\\\');
    const helperAbs = path.resolve('tests/helpers/test-data-dir.js').replace(/\\/g, '\\\\');
    const code = `
      import { describe, it, expect } from 'vitest';
      import fs from 'fs';
      import path from 'path';
      import { createRequire } from 'module';
      const require = createRequire(import.meta.url);
      const { getDataDir } = require('${dataDirAbs}');
      const helper = require('${helperAbs}');
      describe('ownership child', () => {
        it('chooses different dir', () => {
          const dir = getDataDir();
          const inherited = process.env.INHERITED_DIR;
          if (!dir.includes('mm-test-')) throw new Error('not isolated');
          if (dir === inherited) throw new Error('reused inherited dir: ' + dir);
          if (!fs.existsSync(dir)) throw new Error('dir not exists');
          // Verify parent still exists and not deleted
          if (!fs.existsSync(inherited)) throw new Error('parent dir was deleted');
          if (!fs.existsSync(path.join(inherited, 'parent-marker.txt'))) throw new Error('parent marker deleted');
          // Verify isSafe
          if (!helper.isSafeTestDir(dir)) throw new Error('not safe');
          const cleanupResult = helper.cleanupTestDataDir(inherited);
          if (cleanupResult.reason !== 'not owned') throw new Error('foreign cleanup was not refused');
          if (!fs.existsSync(path.join(inherited, 'parent-marker.txt'))) throw new Error('foreign cleanup removed parent');
          console.log('CHILD_DIR:' + dir);
          console.log('PARENT_DIR:' + inherited);
        });
      });
    `;
    const result = await runChildVitest(code, { MULTIMANAGER_DATA_DIR: inherited, INHERITED_DIR: inherited });
    if (result.status !== 0) {
      console.error(result.stdout);
      console.error(result.stderr);
    }
    expect(result.status).toBe(0);
    const childDir = (result.stdout.match(/CHILD_DIR:(.+)/) || [])[1]?.trim();
    expect(childDir).toBeTruthy();
    expect(childDir).not.toBe(inherited);
    expect(fs.existsSync(parentDir)).toBe(true);
    expect(fs.existsSync(parentMarker)).toBe(true);
    // Cleanup parent marker
    try { fs.unlinkSync(parentMarker); } catch {}
  }, 15000);
});

describe('lifecycle: process handlers registered once per worker', () => {
  it('setupFiles не накапливает listeners при многократном вызове', async () => {
    const setupAbs = pathToFileURL(path.resolve('tests/setup/test-data-isolation.setup.js')).href;
    const helperAbs = path.resolve('tests/helpers/test-data-dir.js').replace(/\\/g, '/');
    const script = `
      (async () => {
        const beforeExit = process.listenerCount('exit');
        const beforeBeforeExit = process.listenerCount('beforeExit');
        const beforeSigInt = process.listenerCount('SIGINT');
        const beforeSigTerm = process.listenerCount('SIGTERM');
        await import('${setupAbs}');
        const midExit = process.listenerCount('exit');
        const midBeforeExit = process.listenerCount('beforeExit');
        await import('${setupAbs}?t=' + Date.now());
        const afterExit = process.listenerCount('exit');
        const afterBeforeExit = process.listenerCount('beforeExit');
        const afterSigInt = process.listenerCount('SIGINT');
        const afterSigTerm = process.listenerCount('SIGTERM');
        if (afterExit !== midExit) { console.error('exit should not increase on second import', midExit, afterExit); process.exit(1); }
        if (afterBeforeExit !== midBeforeExit) { console.error('beforeExit should not increase', midBeforeExit, afterBeforeExit); process.exit(1); }
        if (afterSigInt !== beforeSigInt) { console.error('SIGINT should not be added', beforeSigInt, afterSigInt); process.exit(1); }
        if (afterSigTerm !== beforeSigTerm) { console.error('SIGTERM should not be added', beforeSigTerm, afterSigTerm); process.exit(1); }
        // Helper reuse should not add listeners
        // For CJS helper, use createRequire.
        const { createRequire } = await import('module');
        const req = createRequire(import.meta.url);
        const hh = req('${helperAbs}');
        const d1 = hh.ensureTestDataDir();
        const d2 = hh.ensureTestDataDir();
        const d3 = hh.ensureTestDataDir();
        if (d1 !== d2 || d2 !== d3) { console.error('reuse failed', d1, d2, d3); process.exit(1); }
        if (process.listenerCount('exit') !== afterExit) { console.error('ensure should not add listeners'); process.exit(1); }
        console.log('ok');
      })();
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS });
    if (result.status !== 0) { console.error(result.stdout); console.error(result.stderr); }
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('ok');
  });
});

describe('entry points and CWD', () => {
  it('параллельные процессы используют разные SQLite paths (concurrent spawn)', async () => {
    const dataDirAbs2 = path.resolve('src/core/data-dir.js').replace(/\\/g, '\\\\');
    const helperAbs = path.resolve('tests/helpers/test-data-dir.js').replace(/\\/g, '\\\\');
    const readyBarrier = path.join(os.tmpdir(), `mm-barrier-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    fs.mkdirSync(readyBarrier, { recursive: true });
    const codeTemplate = (label) => `
      import { describe, it, expect } from 'vitest';
      import { createRequire } from 'module';
      const require = createRequire(import.meta.url);
      const { getDataDir } = require('${dataDirAbs2}');
      const fs = require('fs');
      const path = require('path');
      const os = require('os');
      describe('${label}', () => {
        it('has unique dir and concurrent', async () => {
          const dir = getDataDir();
          console.log('DIR_${label}:' + dir);
          expect(dir).toContain('mm-test-');
          // Signal ready and wait for peer
          const barrier = '${readyBarrier.replace(/\\/g, '\\\\')}';
          const myFile = path.join(barrier, '${label}');
          fs.writeFileSync(myFile, dir);
          // Wait for peer file up to 5s
          const peer = '${label === 'A' ? 'B' : 'A'}';
          const peerFile = path.join(barrier, peer);
          const start = Date.now();
          while (!fs.existsSync(peerFile) && Date.now() - start < 5000) {
            await new Promise(r => setTimeout(r, 50));
          }
          if (!fs.existsSync(peerFile)) throw new Error('peer not ready');
          const peerDir = fs.readFileSync(peerFile, 'utf8');
          if (peerDir === dir) throw new Error('same dir as peer');
          // Keep DB open for a bit to ensure concurrent access
          const { initDatabase, closeDatabase } = require('${path.resolve('src/db/index.js').replace(/\\/g, '\\\\')}');
          const db = initDatabase();
          await new Promise(r => setTimeout(r, 200));
          closeDatabase();
        });
      });
    `;
    const codeA = codeTemplate('A');
    const codeB = codeTemplate('B');
    let tmpRootA;
    let tmpRootB;
    let resultA;
    let resultB;
    let procA;
    let procB;
    try {
      tmpRootA = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-par-a-'));
      tmpRootB = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-par-b-'));
      const fileA = path.join(tmpRootA, 'test.test.js');
      const fileB = path.join(tmpRootB, 'test.test.js');
      const setupAbsPar = path.resolve('tests/setup/test-data-isolation.setup.js').replace(/\\/g, '/');
      const configContentPar = `export default { test: { include: ['**/*.test.js'], setupFiles: [${JSON.stringify(setupAbsPar)}], globals: true, environment: 'node' } };`;
      const configA = path.join(tmpRootA, 'vitest.config.js');
      const configB = path.join(tmpRootB, 'vitest.config.js');
      fs.writeFileSync(configA, configContentPar);
      fs.writeFileSync(configB, configContentPar);
      fs.writeFileSync(fileA, codeA);
      fs.writeFileSync(fileB, codeB);
      const vitestBin = path.resolve('node_modules', 'vitest', 'vitest.mjs');
      const env = { ...process.env };
      delete env.MULTIMANAGER_DATA_DIR;
      // Start both children before awaiting either one; the barrier in each
      // child proves they were alive at the same time.
      procA = spawn(process.execPath, [vitestBin, 'run', fileA, '--config', configA], { env, stdio: 'pipe', cwd: tmpRootA });
      procB = spawn(process.execPath, [vitestBin, 'run', fileB, '--config', configB], { env, stdio: 'pipe', cwd: tmpRootB });
      [resultA, resultB] = await Promise.all([waitForChild(procA), waitForChild(procB)]);
    } finally {
      const livingChildren = [procA, procB].filter((child) => child && child.exitCode === null);
      await Promise.all(livingChildren.map((child) => killProcessTree(child)));
      const exits = livingChildren.map((child) => new Promise((resolve) => {
        if (child.exitCode !== null) resolve();
        else child.once('close', resolve);
      }));
      await Promise.race([Promise.all(exits), new Promise((_, reject) => setTimeout(
        () => reject(new Error(`child teardown exceeded ${TEARDOWN_TIMEOUT_MS}ms`)),
        TEARDOWN_TIMEOUT_MS
      ))]);
      if (tmpRootA) try { fs.rmSync(tmpRootA, { recursive: true, force: true }); } catch {}
      if (tmpRootB) try { fs.rmSync(tmpRootB, { recursive: true, force: true }); } catch {}
      try { fs.rmSync(readyBarrier, { recursive: true, force: true }); } catch {}
    }
    if (resultA.code !== 0) { console.error('A stdout', resultA.stdout); console.error('A stderr', resultA.stderr); }
    if (resultB.code !== 0) { console.error('B stdout', resultB.stdout); console.error('B stderr', resultB.stderr); }
    expect(resultA.code).toBe(0);
    expect(resultB.code).toBe(0);
    const dirA = (resultA.stdout.match(/DIR_A:(.+)/) || [])[1]?.trim();
    const dirB = (resultB.stdout.match(/DIR_B:(.+)/) || [])[1]?.trim();
    expect(dirA).toBeTruthy();
    expect(dirB).toBeTruthy();
    expect(dirA).not.toBe(dirB);
  }, 20000);

  it('путь не зависит от process.cwd() - реальный внешний cwd', async () => {
    const dataDirAbs3 = path.resolve('src/core/data-dir.js').replace(/\\/g, '\\\\');
    const externalCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-cwd-test-'));
    try {
    const helperAbs = path.resolve('tests/helpers/test-data-dir.js').replace(/\\/g, '\\\\');
    const setupAbs = path.resolve('tests/setup/test-data-isolation.setup.js').replace(/\\/g, '\\\\');
    // Create a temporary vitest config inside externalCwd with absolute paths (plain object, no vitest/config import)
    const configContent = `
      export default {
        test: {
          include: ['**/*.test.js'],
          setupFiles: ['${setupAbs}'],
          globals: true,
          environment: 'node',
        },
      };
    `;
    const tempConfig = path.join(externalCwd, 'vitest.test.config.js');
    fs.writeFileSync(tempConfig, configContent, 'utf8');
    const code = `
      import { describe, it, expect } from 'vitest';
      import { createRequire } from 'module';
      const require = createRequire(import.meta.url);
      const { getDataDir } = require('${dataDirAbs3}');
      import path from 'path';
      describe('cwd', () => {
        it('absolute and not cwd', () => {
          const dir = getDataDir();
          const cwd = process.cwd();
          console.log('CWD:' + cwd);
          console.log('DIR:' + dir);
          if (!path.isAbsolute(dir)) throw new Error('not absolute: ' + dir);
          if (dir.startsWith(cwd + path.sep) || dir === cwd) throw new Error('dir inside cwd, should be in os.tmpdir');
          const os = require('os');
          if (!dir.startsWith(path.resolve(os.tmpdir()) + path.sep)) throw new Error('not in tmpdir: ' + dir);
          if (cwd !== '${externalCwd.replace(/\\/g, '\\\\')}') throw new Error('cwd mismatch: ' + cwd);
        });
      });
    `;
    const testFile = path.join(externalCwd, 'cwd.test.js');
    fs.writeFileSync(testFile, code, 'utf8');
    const vitestBin = path.resolve('node_modules', 'vitest', 'vitest.mjs');
    const result = spawnSync(process.execPath, [vitestBin, 'run', testFile, '--config', tempConfig, '--reporter', 'verbose'], {
      env: { ...process.env },
      encoding: 'utf8',
      timeout: CHILD_TIMEOUT_MS,
      cwd: externalCwd,
    });
    if (result.status !== 0) {
      console.error('CWD child stdout', result.stdout);
      console.error('CWD child stderr', result.stderr);
    }
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('CWD:' + externalCwd);
    } finally {
      try { fs.rmSync(externalCwd, { recursive: true, force: true }); } catch {}
    }
  }, 15000);
});
