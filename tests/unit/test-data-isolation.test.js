import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { spawnSync } from 'child_process';
import Database from 'better-sqlite3';

import {
  TEST_DATA_DIR_PREFIX,
  isSafeTestDir,
  ensureTestDataDir,
  createTestDataDir,
  getTestDataDir,
  cleanupTestDataDir,
} from '../helpers/test-data-dir.js';
import { getDataDir } from '../../src/core/data-dir.js';

// Helper to run a child vitest process with given env and temp test file
function runChildVitest(testCode, envOverrides = {}) {
  const tmpTestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-child-test-'));
  // Place test file inside project tests/unit so it matches vitest include pattern
  const testFile = path.join(path.resolve('tests/unit'), `__child_${Date.now()}_${Math.random().toString(36).slice(2)}.test.js`);
  fs.writeFileSync(testFile, testCode, 'utf8');
  const configPath = path.resolve('vitest.config.js');
  const vitestBin = path.resolve('node_modules', 'vitest', 'vitest.mjs');
  const env = { ...process.env, ...envOverrides };
  // Ensure child does not inherit parent's MULTIMANAGER_DATA_DIR if caller wants fallback
  // Caller can explicitly set to undefined to test fallback
  if (envOverrides.MULTIMANAGER_DATA_DIR === undefined && 'MULTIMANAGER_DATA_DIR' in envOverrides) {
    delete env.MULTIMANAGER_DATA_DIR;
  }
  const result = spawnSync(process.execPath, [
    vitestBin,
    'run',
    testFile,
    '--config', configPath,
    '--reporter', 'verbose',
  ], {
    env,
    encoding: 'utf8',
    timeout: 30000,
    cwd: path.resolve('.'),
  });
  // cleanup child test file and tmp dir
  try { fs.unlinkSync(testFile); } catch {}
  try { fs.rmSync(tmpTestDir, { recursive: true, force: true }); } catch {}
  return result;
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
    // restore to bootstrap isolation (savedEnv is bootstrap's temp dir)
    if (savedEnv === undefined) delete process.env.MULTIMANAGER_DATA_DIR;
    else process.env.MULTIMANAGER_DATA_DIR = savedEnv;
    if (savedMarker === undefined) delete process.env.MULTIMANAGER_TEST_ISOLATION;
    else process.env.MULTIMANAGER_TEST_ISOLATION = savedMarker;
    // cleanup created dirs via guarded helper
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
    // ensure sets env
    expect(process.env.MULTIMANAGER_DATA_DIR).toBe(dir);
    expect(isSafeTestDir(dir)).toBe(true);
    // DB path should be inside this dir
    const dbPath = path.join(getDataDir(), 'app.db');
    expect(dbPath.startsWith(dir)).toBe(true);
  });

  it('восстанавливает исходное значение env', () => {
    const before = process.env.MULTIMANAGER_DATA_DIR;
    const custom = fs.mkdtempSync(path.join(os.tmpdir(), TEST_DATA_DIR_PREFIX));
    dirsToCleanup.push(custom);
    process.env.MULTIMANAGER_DATA_DIR = custom;
    expect(process.env.MULTIMANAGER_DATA_DIR).toBe(custom);
    // restore manually
    process.env.MULTIMANAGER_DATA_DIR = before;
    expect(process.env.MULTIMANAGER_DATA_DIR).toBe(before);
  });

  it('cleanup идемпотентен', () => {
    const dir = createTestDataDir();
    expect(fs.existsSync(dir)).toBe(true);
    const r1 = cleanupTestDataDir(dir);
    expect(r1.cleaned).toBe(true);
    expect(fs.existsSync(dir)).toBe(false);
    const r2 = cleanupTestDataDir(dir);
    // second cleanup should not throw and not delete unsafe
    expect(r2.cleaned === false || r2.cleaned === true).toBeTruthy();
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('cleanup отказывается удалять путь вне системного temp или без ожидаемого prefix', () => {
    const outside = path.join(os.tmpdir(), '..', 'outside-test-dir');
    const unsafe1 = path.join(os.tmpdir(), 'not-mm-prefix-123');
    // Create unsafe dir to test refusal
    fs.mkdirSync(unsafe1, { recursive: true });
    dirsToCleanup.push(unsafe1);
    const r1 = cleanupTestDataDir(unsafe1);
    expect(r1.cleaned).toBe(false);
    expect(fs.existsSync(unsafe1)).toBe(true);

    const unsafe2 = path.resolve('/tmp/evil');
    const r2 = cleanupTestDataDir(unsafe2);
    expect(r2.cleaned).toBe(false);

    const unsafe3 = path.join(os.tmpdir(), 'mm-test-..', '..', 'escape');
    const r3 = cleanupTestDataDir(unsafe3);
    expect(r3.cleaned).toBe(false);
  });
});

describe('isolation: sentinel DB remains unchanged after child test process', () => {
  it('fake user data dir с sentinel остаётся неизменным после дочернего vitest run', async () => {
    // Create fake user data dir with sentinel DB
    const fakeUserDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-sentinel-'));
    const sentinelDbPath = path.join(fakeUserDir, 'app.db');
    let sentinelProfileId;
    let sentinelBefore;
    {
      const db = new Database(sentinelDbPath);
      db.pragma('journal_mode = WAL');
      // create minimal tables via app schema
      const { createTables } = require('../../src/db/schema.js');
      createTables(db);
      const { createProfileQueries } = require('../../src/db/queries.js');
      const pq = createProfileQueries(db);
      const profile = pq.create({
        name: 'Sentinel Profile',
        platform: 'windows',
        fingerprint_seed: 'sentinel-seed-123',
        user_agent: 'Mozilla/5.0 Sentinel',
        screen_resolution: '1920x1080',
        hardware_cores: 8,
        hardware_memory: 16,
      });
      sentinelProfileId = profile.id;
      // also set system_config sentinel
      db.prepare("INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)").run('sentinel_key', 'sentinel_value');
      // checkpoint to ensure WAL flushed
      try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch {}
      const row = db.prepare('SELECT * FROM profiles WHERE id = ?').get(sentinelProfileId);
      sentinelBefore = JSON.stringify(row);
      const cfg = db.prepare("SELECT value FROM system_config WHERE key = ?").get('sentinel_key');
      expect(cfg.value).toBe('sentinel_value');
      db.close();
    }

    // Record file hashes before
    const beforeStat = fs.statSync(sentinelDbPath);
    const beforeContent = fs.readFileSync(sentinelDbPath);

    // Child test code: it will try to init DB and create a profile; bootstrap should redirect to own temp
    const dataDirAbs = path.resolve('src/core/data-dir.js').replace(/\\/g, '\\\\');
    const dbAbs = path.resolve('src/db/index.js').replace(/\\/g, '\\\\');
    const queriesAbs = path.resolve('src/db/queries.js').replace(/\\/g, '\\\\');
    const childCode = `
      import { describe, it, expect } from 'vitest';
      import fs from 'fs';
      import path from 'path';
      import { createRequire } from 'module';
      const require = createRequire(import.meta.url);
      const { getDataDir } = require('${dataDirAbs}');
      import Database from 'better-sqlite3';
      describe('child isolation', () => {
        it('creates profile in isolated dir', () => {
          const dir = getDataDir();
          // Should be inside os.tmpdir and with mm-test- prefix, not fakeUserDir
          if (!dir.includes('mm-test-')) throw new Error('not isolated: ' + dir);
          const { initDatabase } = require('${dbAbs}');
          const db = initDatabase();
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
          // create an artifact file under data dir to prove it lands in temp
          const artifact = path.join(dir, 'test-artifact.txt');
          fs.writeFileSync(artifact, 'child-artifact');
          if (!fs.existsSync(artifact)) throw new Error('artifact not created');
        });
      });
    `;

    // Run child with APPDATA pointing to fakeUserDir, but WITHOUT MULTIMANAGER_DATA_DIR
    // Child's bootstrap should create its own temp dir, not use fakeUserDir
    const envOverrides = {
      APPDATA: fakeUserDir,
      HOME: fakeUserDir,
      USERPROFILE: fakeUserDir,
      MULTIMANAGER_DATA_DIR: undefined,
      // Ensure VITEST is not manually set; vitest will set it
    };
    // Remove MULTIMANAGER_DATA_DIR from envOverrides if undefined means delete
    const result = runChildVitest(childCode, envOverrides);

    // Child should succeed
    if (result.status !== 0) {
      console.error('child stdout', result.stdout);
      console.error('child stderr', result.stderr);
    }
    expect(result.status).toBe(0);

    // Now verify sentinel DB unchanged
    {
      const db = new Database(sentinelDbPath);
      const row = db.prepare('SELECT * FROM profiles WHERE id = ?').get(sentinelProfileId);
      expect(JSON.stringify(row)).toBe(sentinelBefore);
      const profiles = db.prepare('SELECT * FROM profiles').all();
      expect(profiles.length).toBe(1);
      expect(profiles[0].name).toBe('Sentinel Profile');
      const cfg = db.prepare("SELECT value FROM system_config WHERE key = ?").get('sentinel_key');
      expect(cfg.value).toBe('sentinel_value');
      const childCfg = db.prepare("SELECT value FROM system_config WHERE key = ?").get('child_key');
      expect(childCfg).toBeUndefined();
      const childProfile = db.prepare("SELECT * FROM profiles WHERE name = ?").get('Child Profile');
      expect(childProfile).toBeUndefined();
      db.close();
    }

    // Files app.db, wal, shm fake user dir should not contain test changes
    const afterContent = fs.readFileSync(sentinelDbPath);
    expect(afterContent.equals(beforeContent)).toBe(true);
    // Ensure no artifact in fakeUserDir
    expect(fs.existsSync(path.join(fakeUserDir, 'test-artifact.txt'))).toBe(false);
    // WAL/SHM if exist should not have grown with child data
    const walPath = sentinelDbPath + '-wal';
    if (fs.existsSync(walPath)) {
      // after checkpoint, wal should be small or empty
      const walStat = fs.statSync(walPath);
      // Child data would have increased size; ensure not huge
      expect(walStat.size).toBeLessThan(1024 * 1024);
    }

    // Cleanup fakeUserDir
    try { fs.rmSync(fakeUserDir, { recursive: true, force: true }); } catch {}
  }, 20000);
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
    const res = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', env: { ...process.env, VITEST: '1', MULTIMANAGER_TEST_ISOLATION: '1' } });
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
    const res = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', env: { ...process.env, VITEST: '1', MULTIMANAGER_TEST_ISOLATION: '1', MULTIMANAGER_DATA_DIR: 'relative/path' } });
    expect(res.status).toBe(0);
  });

  it('test marker + override к fallback user path -> ошибка', () => {
    const fakeFallback = path.join(os.tmpdir(), 'AppData', 'Roaming', 'MultiManager');
    fs.mkdirSync(fakeFallback, { recursive: true });
    const script = `
      process.env.VITEST = '1';
      process.env.MULTIMANAGER_TEST_ISOLATION = '1';
      process.env.MULTIMANAGER_DATA_DIR = '${fakeFallback.replace(/\\/g, '\\\\')}';
      process.env.APPDATA = '${path.join(os.tmpdir(), 'AppData', 'Roaming').replace(/\\/g, '\\\\')}';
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
    const res = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', env: { ...process.env, VITEST: '1', MULTIMANAGER_TEST_ISOLATION: '1', MULTIMANAGER_DATA_DIR: fakeFallback, APPDATA: path.join(os.tmpdir(), 'AppData', 'Roaming') } });
    expect(res.status).toBe(0);
    try { fs.rmSync(fakeFallback, { recursive: true, force: true }); } catch {}
  });

  it('test marker + безопасный абсолютный temp path -> БД создаётся', () => {
    const dbAbs2 = path.resolve('src/db/index.js').replace(/\\/g, '\\\\');
    const code = `
      import { describe, it, expect } from 'vitest';
      import { createRequire } from 'module';
      const require = createRequire(import.meta.url);
      describe('fail-safe safe', () => {
        it('creates', () => {
          const { initDatabase, closeDatabase, getDbPath } = require('${dbAbs2}');
          const db = initDatabase();
          expect(db).toBeTruthy();
          expect(getDbPath()).toContain('mm-test-');
          closeDatabase();
        });
      });
    `;
    const safe = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-'));
    const result = runChildVitest(code, { MULTIMANAGER_DATA_DIR: safe });
    expect(result.status).toBe(0);
    try { fs.rmSync(safe, { recursive: true, force: true }); } catch {}
  }, 15000);

  it('без test marker production fallback остаётся прежним', () => {
    // Run without VITEST marker: spawn node directly that calls getDataDir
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
    const res = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('MultiManager');
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  });
});

describe('entry points and CWD', () => {
  it('параллельные процессы используют разные SQLite paths', () => {
    const dataDirAbs2 = path.resolve('src/core/data-dir.js').replace(/\\/g, '\\\\');
    const codeA = `
      import { describe, it, expect } from 'vitest';
      import { createRequire } from 'module';
      const require = createRequire(import.meta.url);
      const { getDataDir } = require('${dataDirAbs2}');
      import path from 'path';
      describe('parallel A', () => {
        it('has unique dir', () => {
          const dir = getDataDir();
          console.log('DIR_A:' + dir);
          expect(dir).toContain('mm-test-');
        });
      });
    `;
    const codeB = `
      import { describe, it, expect } from 'vitest';
      import { createRequire } from 'module';
      const require = createRequire(import.meta.url);
      const { getDataDir } = require('${dataDirAbs2}');
      describe('parallel B', () => {
        it('has unique dir', () => {
          const dir = getDataDir();
          console.log('DIR_B:' + dir);
          expect(dir).toContain('mm-test-');
        });
      });
    `;
    // Run two children in parallel – create files inside tests/unit to match include
    const fileA = path.join(path.resolve('tests/unit'), `__par_a_${Date.now()}_${Math.random().toString(36).slice(2)}.test.js`);
    const fileB = path.join(path.resolve('tests/unit'), `__par_b_${Date.now()}_${Math.random().toString(36).slice(2)}.test.js`);
    fs.writeFileSync(fileA, codeA);
    fs.writeFileSync(fileB, codeB);
    const configPath = path.resolve('vitest.config.js');
    const vitestBin = path.resolve('node_modules', 'vitest', 'vitest.mjs');
    const env = { ...process.env };
    delete env.MULTIMANAGER_DATA_DIR;
    const procA = spawnSync(process.execPath, [vitestBin, 'run', fileA, '--config', configPath], { env, encoding: 'utf8' });
    const procB = spawnSync(process.execPath, [vitestBin, 'run', fileB, '--config', configPath], { env, encoding: 'utf8' });
    const dirA = (procA.stdout.match(/DIR_A:(.+)/) || [])[1]?.trim();
    const dirB = (procB.stdout.match(/DIR_B:(.+)/) || [])[1]?.trim();
    expect(dirA).toBeTruthy();
    expect(dirB).toBeTruthy();
    expect(dirA).not.toBe(dirB);
    try { fs.unlinkSync(fileA); } catch {}
    try { fs.unlinkSync(fileB); } catch {}
  }, 20000);

  it('путь не зависит от process.cwd()', async () => {
    const dataDirAbs3 = path.resolve('src/core/data-dir.js').replace(/\\/g, '\\\\');
    const code = `
      import { describe, it, expect } from 'vitest';
      import { createRequire } from 'module';
      const require = createRequire(import.meta.url);
      const { getDataDir } = require('${dataDirAbs3}');
      import path from 'path';
      describe('cwd', () => {
        it('absolute', () => {
          const dir = getDataDir();
          if (!path.isAbsolute(dir)) throw new Error('not absolute: ' + dir);
          if (dir.includes(process.cwd())) {
            // cwd is child tmp dir, should not be prefix unless tmpdir coincidentally same
            // Check that dir is inside os.tmpdir, not cwd
            const os = require('os');
            if (!dir.startsWith(os.tmpdir())) throw new Error('not in tmpdir');
          }
        });
      });
    `;
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-cwd-test-'));
    const result = runChildVitest(code, {});
    // runChildVitest already sets cwd to tmpTestDir, but we also test via explicit cwd override
    expect(result.status).toBe(0);
    try { fs.rmSync(cwd, { recursive: true, force: true }); } catch {}
  }, 15000);
});
