import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { spawn } from 'child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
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

const NODE_CHILD_TIMEOUT_MS = 5000;
const VITEST_CHILD_TIMEOUT_MS = 10000;
const TEARDOWN_TIMEOUT_MS = 5000;
const KILL_CALLBACK_TIMEOUT_MS = 4000;
const TIMEOUT_SAFETY_MARGIN_MS = 3000;
const NODE_CHILD_TEST_TIMEOUT_MS = 15000;
const VITEST_CHILD_TEST_TIMEOUT_MS = 20000;
if (NODE_CHILD_TIMEOUT_MS + TEARDOWN_TIMEOUT_MS + TIMEOUT_SAFETY_MARGIN_MS >= NODE_CHILD_TEST_TIMEOUT_MS
  || VITEST_CHILD_TIMEOUT_MS + TEARDOWN_TIMEOUT_MS + TIMEOUT_SAFETY_MARGIN_MS >= VITEST_CHILD_TEST_TIMEOUT_MS) {
  throw new Error('Child test timeout budget is not safe');
}

function killProcessTree(child, timeoutMs = KILL_CALLBACK_TIMEOUT_MS) {
  const pid = child?.pid ?? null;
  if (!child) {
    return Promise.resolve({ pid, killError: new Error('Child process was not created'), alreadyClosed: false });
  }
  if (!Number.isInteger(pid) || pid <= 0) {
    return Promise.resolve({ pid, killError: new Error('Child has no valid PID'), alreadyClosed: false });
  }
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ pid, killError: new Error(`tree-kill callback timed out after ${timeoutMs}ms`), alreadyClosed: false });
    }, timeoutMs);
    try {
      treeKill(pid, 'SIGKILL', (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ pid, killError: error || null, alreadyClosed: false });
      });
    } catch (error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ pid, killError: error, alreadyClosed: false });
    }
  });
}

function waitForChild(child, options = {}) {
  const runTimeoutMs = options.timeoutMs ?? NODE_CHILD_TIMEOUT_MS;
  const teardownTimeoutMs = options.teardownTimeoutMs ?? TEARDOWN_TIMEOUT_MS;
  const killFn = options.killFn ?? ((target) => killProcessTree(target));
  const startedAt = Date.now();
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let spawnError = null;
    let killError = null;
    let timedOut = false;
    let closed = false;
    let state = 'running';
    let settled = false;
    let killSettled = false;
    let closeCode = null;
    let closeSignal = null;
    let runTimer;
    let teardownTimer;
    const result = () => ({
      pid: child?.pid ?? null,
      code: closeCode,
      signal: closeSignal,
      spawnError,
      killError,
      timedOut,
      closed,
      stdout,
      stderr,
      durationMs: Date.now() - startedAt,
      state,
    });
    const cleanup = () => {
      clearTimeout(runTimer);
      clearTimeout(teardownTimer);
      child?.stdout?.removeListener('data', onStdout);
      child?.stderr?.removeListener('data', onStderr);
      child?.removeListener('close', onClose);
    };
    const finish = (nextState) => {
      if (settled) return;
      settled = true;
      state = nextState;
      cleanup();
      resolve(result());
    };
    const onStdout = (data) => { stdout += data; };
    const onStderr = (data) => { stderr += data; };
    const onError = (error) => {
      if (closed || settled) return;
      spawnError = error;
      if (state === 'running') state = 'failed';
      // A created child can emit error before close; retain diagnostics and wait.
    };
    const onClose = (code, signal) => {
      if (settled) return;
      closed = true;
      closeCode = code;
      closeSignal = signal;
      if (timedOut) finish('timed_out_closed');
      else finish(spawnError ? 'failed' : 'completed');
    };
    child?.stdout?.on('data', onStdout);
    child?.stderr?.on('data', onStderr);
    child?.on('error', onError);
    child?.once('close', onClose);
    if (!child) {
      spawnError = new Error('Child process was not created');
      finish('failed');
      return;
    }
    runTimer = setTimeout(async () => {
      if (settled) return;
      timedOut = true;
      state = 'terminating';
      teardownTimer = setTimeout(() => {
        if (!killSettled && !killError) {
          killError = new Error('tree-kill callback did not settle before teardown deadline');
        }
        finish('timed_out_unclosed');
      }, teardownTimeoutMs);
      try {
        const killResult = await killFn(child);
        if (settled) return;
        killSettled = true;
        if (killResult?.killError) killError = killResult.killError;
      } catch (error) {
        if (settled) return;
        killSettled = true;
        killError = error;
      }
    }, runTimeoutMs);
  });
}

function formatChildFailure(result, context, extra = '') {
  return [
    context,
    `pid=${result?.pid ?? 'unknown'} status=${result?.code ?? 'null'} signal=${result?.signal ?? 'null'}`,
    `timedOut=${result?.timedOut ?? 'unknown'} closed=${result?.closed ?? 'unknown'} state=${result?.state ?? 'unknown'}`,
    `spawnError=${result?.spawnError?.stack || result?.spawnError?.message || 'none'}`,
    `killError=${result?.killError?.stack || result?.killError?.message || 'none'}`,
    `cleanupError=${result?.cleanupError?.stack || result?.cleanupError?.message || 'none'}`,
    `stdout=${result?.stdout || ''}`,
    `stderr=${result?.stderr || ''}`,
    `tempPath=${result?.tempPath || 'none'}`,
    extra,
  ].filter(Boolean).join('\n');
}

function cleanupChildProject(tmpTestDir, result, rmSync = fs.rmSync) {
  const tempPath = path.resolve(tmpTestDir);
  if (!result) {
    try {
      rmSync(tempPath, { recursive: true, force: true });
      if (fs.existsSync(tempPath)) {
        throw new Error(`Cleanup returned without deleting temp path: ${tempPath}`);
      }
      return { cleaned: true };
    } catch (error) {
      return { cleaned: false, cleanupError: error, tempPath };
    }
  }
  if (result.closed === true) {
    try {
      rmSync(tempPath, { recursive: true, force: true });
      if (fs.existsSync(tempPath)) {
        throw new Error(`Cleanup returned without deleting temp path: ${tempPath}`);
      }
    } catch (error) {
      result.cleanupError = error;
      result.tempPath = tempPath;
    }
  } else {
    result.tempPath = tempPath;
  }
  return result;
}

async function runNodeChild(script, options = {}) {
  const spawnFn = options.spawnFn ?? spawn;
  const child = spawnFn(process.execPath, options.args || ['-e', script], {
    env: options.env || process.env,
    cwd: options.cwd,
    stdio: 'pipe',
  });
  const result = await waitForChild(child, {
    timeoutMs: options.timeoutMs ?? NODE_CHILD_TIMEOUT_MS,
    teardownTimeoutMs: options.teardownTimeoutMs ?? TEARDOWN_TIMEOUT_MS,
  });
  if (result.timedOut) {
    result.stderr += `\nchild watchdog timed out after ${options.timeoutMs ?? NODE_CHILD_TIMEOUT_MS}ms`;
  }
  return { ...result, status: result.code };
}

async function runChildVitest(testCode, options = {}) {
  const envOverrides = options.env || {};
  const mkdtempSync = options.mkdtempSync ?? fs.mkdtempSync;
  const writeFileSync = options.writeFileSync ?? fs.writeFileSync;
  const rmSync = options.rmSync ?? fs.rmSync;
  const tmpTestDir = mkdtempSync(path.join(os.tmpdir(), 'mm-child-test-'));
  let result = null;
  let primaryError = null;
  let cleanupError = null;
  try {
    const testFile = path.join(tmpTestDir, 'child.test.js');
    writeFileSync(testFile, testCode, 'utf8');
    const setupAbs = path.resolve('tests/setup/test-data-isolation.setup.js').replace(/\\/g, '/');
    const configContent = `export default { test: { include: ['**/*.test.js'], setupFiles: [${JSON.stringify(setupAbs)}], globals: true, environment: 'node' } };`;
    const configPath = path.join(tmpTestDir, 'vitest.config.js');
    writeFileSync(configPath, configContent, 'utf8');
    const vitestBin = path.resolve('node_modules', 'vitest', 'vitest.mjs');
    const env = { ...process.env, ...envOverrides };
    if ('MULTIMANAGER_DATA_DIR' in envOverrides && envOverrides.MULTIMANAGER_DATA_DIR === undefined) delete env.MULTIMANAGER_DATA_DIR;
    if ('MULTIMANAGER_TEST_ISOLATION' in envOverrides && envOverrides.MULTIMANAGER_TEST_ISOLATION === undefined) delete env.MULTIMANAGER_TEST_ISOLATION;
    if ('VITEST' in envOverrides && envOverrides.VITEST === undefined) delete env.VITEST;
    result = await runNodeChild('', {
      env,
      cwd: options.cwd ? path.resolve(options.cwd) : tmpTestDir,
      timeoutMs: options.timeoutMs ?? VITEST_CHILD_TIMEOUT_MS,
      teardownTimeoutMs: options.teardownTimeoutMs ?? TEARDOWN_TIMEOUT_MS,
      spawnFn: options.spawnFn,
      args: [vitestBin, 'run', testFile, '--config', configPath, '--reporter', 'verbose'],
    });
  } catch (error) {
    primaryError = error;
  } finally {
    const cleanupResult = cleanupChildProject(tmpTestDir, result, rmSync);
    if (cleanupResult.cleanupError) {
      if (result) result.cleanupError = cleanupResult.cleanupError;
      cleanupError = cleanupResult.cleanupError;
    }
    if (result && cleanupResult.tempPath) result.tempPath = cleanupResult.tempPath;
  }
  if (primaryError && cleanupError) {
    throw new AggregateError(
      [primaryError, cleanupError],
      `Child Vitest preparation and cleanup failed\nprimaryError=${primaryError.stack || primaryError.message}\ncleanupError=${cleanupError.stack || cleanupError.message}\ntempPath=${path.resolve(tmpTestDir)}`,
    );
  }
  if (primaryError) throw primaryError;
  if (cleanupError && result?.code === 0) {
    throw new Error(formatChildFailure(result, 'child project cleanup'));
  }
  return result;
}

async function finalizeConcurrentChildren(resources, readyBarrier, options = {}) {
  const rmSync = options.rmSync ?? fs.rmSync;
  const cleanupErrors = [];
  const preservedPaths = [];
  const preserve = (target) => {
    const absolute = path.resolve(target);
    if (!preservedPaths.includes(absolute)) preservedPaths.push(absolute);
  };
  await Promise.all(resources.map(async (resource) => {
    if (!resource.supervisor || resource.result) return;
    try {
      resource.result = await resource.supervisor;
    } catch (error) {
      resource.result = {
        pid: resource.child?.pid ?? null,
        code: null,
        signal: null,
        closed: false,
        timedOut: false,
        state: 'failed',
        spawnError: error,
        killError: null,
        stdout: '',
        stderr: '',
      };
    }
  }));

  for (const resource of resources) {
    if (!resource.root) continue;
    const cleanupResult = cleanupChildProject(resource.root, resource.result, rmSync);
    if (cleanupResult.cleanupError) {
      cleanupErrors.push({ label: resource.label, error: cleanupResult.cleanupError, path: path.resolve(resource.root) });
    }
    if (cleanupResult.tempPath) {
      preserve(cleanupResult.tempPath);
    }
  }

  const created = resources.filter(({ child }) => child);
  const allCreatedChildrenClosed = created.every(({ result }) => result?.closed === true);
  let barrierPath = null;
  if (readyBarrier) {
    if (allCreatedChildrenClosed) {
      try {
        rmSync(readyBarrier, { recursive: true, force: true });
        if (fs.existsSync(readyBarrier)) {
          throw new Error(`Cleanup returned without deleting barrier path: ${path.resolve(readyBarrier)}`);
        }
      } catch (error) {
        cleanupErrors.push({ label: 'barrier', error, path: path.resolve(readyBarrier) });
        barrierPath = path.resolve(readyBarrier);
      }
    } else {
      barrierPath = path.resolve(readyBarrier);
    }
  }
  return { cleanupErrors, preservedPaths, barrierPath };
}

function formatConcurrentFailure(resources, primaryError, cleanupErrors, barrierPath, preservedPaths = []) {
  return [
    'Concurrent child lifecycle failed',
    primaryError && `primaryError=${primaryError.stack || primaryError.message}`,
    ...resources.flatMap(({ label, result }) => {
      const errors = [];
      if (result && !result.closed) errors.push(`${label} did not confirm close`);
      if (result?.killError) errors.push(`${label} killError=${result.killError.stack || result.killError.message}`);
      if (result?.cleanupError) errors.push(`${label} cleanupError=${result.cleanupError.stack || result.cleanupError.message}`);
      return errors;
    }),
    ...cleanupErrors.map(({ label, error, path: cleanupPath }) => `${label} cleanupError=${error.stack || error.message} path=${cleanupPath}`),
    barrierPath && `barrier preserved=${barrierPath}`,
    ...preservedPaths.map((preservedPath) => `preservedPath=${preservedPath}`),
    ...resources.map(({ label, result }) => formatChildFailure(result, `concurrent child ${label}`)),
  ].filter(Boolean).join('\n');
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

  it('восстанавливает исходное значение env через restoreEnv() - заданное значение', async () => {
    const helperAbs = path.resolve('tests/helpers/test-data-dir.js').replace(/\\/g, '/');
    const customDir = fs.mkdtempSync(path.join(os.tmpdir(), TEST_DATA_DIR_PREFIX));
    dirsToCleanup.push(customDir);
    const script = `
      const helper = require('${helperAbs}');
      const fs = require('fs');
      const customDir = '${customDir.replace(/\\/g, '\\\\')}';
      const createdDirs = [];
      const cleanupFailures = [];
      let primaryError;
      try {
        process.env.MULTIMANAGER_DATA_DIR = customDir;
        process.env.MULTIMANAGER_TEST_ISOLATION = '1';
        const newDir = helper.ensureTestDataDir();
        createdDirs.push(newDir);
        if (newDir === customDir) throw new Error('should create new, not reuse custom');
        if (process.env.MULTIMANAGER_DATA_DIR !== newDir) throw new Error('env not set to newDir');
        helper.restoreEnv();
        if (process.env.MULTIMANAGER_DATA_DIR !== customDir) throw new Error('restore failed');
        if (process.env.MULTIMANAGER_TEST_ISOLATION !== '1') throw new Error('marker restore failed');
        if (!fs.existsSync(customDir)) throw new Error('customDir should not be deleted');
      } catch (error) {
        primaryError = error;
      } finally {
        for (const dir of createdDirs) {
          try {
            const cleanup = helper.cleanupTestDataDir(dir);
            if (cleanup.cleaned !== true) cleanupFailures.push({ dir, cleanup });
          } catch (error) {
            cleanupFailures.push({ dir, thrown: error });
          }
        }
      }
      if (primaryError || cleanupFailures.length) {
        console.error(JSON.stringify({ primaryError: primaryError && (primaryError.stack || primaryError.message), cleanupFailures: cleanupFailures.map(({ dir, cleanup, thrown }) => ({ dir, cleaned: cleanup?.cleaned, reason: cleanup?.reason, error: cleanup?.error && (cleanup.error.stack || cleanup.error.message), thrown: thrown && (thrown.stack || thrown.message) })) }, null, 2));
        process.exitCode = 1;
      } else console.log('ok');
    `;
    const result = await runNodeChild(script, { env: { ...process.env }, timeoutMs: NODE_CHILD_TIMEOUT_MS });
    expect(result.status, formatChildFailure(result, 'restore explicit env')).toBe(0);
    expect(result.stdout).toContain('ok');
    // Parent not affected
    expect(process.env.MULTIMANAGER_DATA_DIR).not.toBe(customDir);
    try { if (fs.existsSync(customDir)) fs.rmSync(customDir, { recursive: true, force: true }); } catch {}
    // Re-ensure bootstrap still intact
    expect(isSafeTestDir(process.env.MULTIMANAGER_DATA_DIR)).toBe(true);
  }, NODE_CHILD_TEST_TIMEOUT_MS);

  it('восстанавливает исходное отсутствие env через restoreEnv()', async () => {
    const helperAbs = path.resolve('tests/helpers/test-data-dir.js').replace(/\\/g, '/');
    const script = `
      const helper = require('${helperAbs}');
      const createdDirs = [];
      const cleanupFailures = [];
      let primaryError;
      try {
        delete process.env.MULTIMANAGER_DATA_DIR;
        delete process.env.MULTIMANAGER_TEST_ISOLATION;
        const newDir = helper.ensureTestDataDir();
        createdDirs.push(newDir);
        if (!process.env.MULTIMANAGER_DATA_DIR) throw new Error('env not set');
        if (process.env.MULTIMANAGER_TEST_ISOLATION !== '1') throw new Error('marker not set');
        helper.restoreEnv();
        if (process.env.MULTIMANAGER_DATA_DIR !== undefined) throw new Error('env should be undefined after restore');
        if (process.env.MULTIMANAGER_TEST_ISOLATION !== undefined) throw new Error('marker should be undefined');
      } catch (error) {
        primaryError = error;
      } finally {
        for (const dir of createdDirs) {
          try {
            const cleanup = helper.cleanupTestDataDir(dir);
            if (cleanup.cleaned !== true) cleanupFailures.push({ dir, cleanup });
          } catch (error) {
            cleanupFailures.push({ dir, thrown: error });
          }
        }
      }
      if (primaryError || cleanupFailures.length) {
        console.error(JSON.stringify({ primaryError: primaryError && (primaryError.stack || primaryError.message), cleanupFailures: cleanupFailures.map(({ dir, cleanup, thrown }) => ({ dir, cleaned: cleanup?.cleaned, reason: cleanup?.reason, error: cleanup?.error && (cleanup.error.stack || cleanup.error.message), thrown: thrown && (thrown.stack || thrown.message) })) }, null, 2));
        process.exitCode = 1;
      } else console.log('ok');
    `;
    const childEnv = { ...process.env };
    delete childEnv.MULTIMANAGER_DATA_DIR;
    delete childEnv.MULTIMANAGER_TEST_ISOLATION;
    const result = await runNodeChild(script, { env: childEnv, timeoutMs: NODE_CHILD_TIMEOUT_MS });
    expect(result.status, formatChildFailure(result, 'restore missing env')).toBe(0);
    expect(result.stdout).toContain('ok');
  }, NODE_CHILD_TEST_TIMEOUT_MS);

  it('восстанавливает после ветки reuse текущего worker-owned directory', async () => {
    const helperAbs = path.resolve('tests/helpers/test-data-dir.js').replace(/\\/g, '/');
    const script = `
      const helper = require('${helperAbs}');
      const createdDirs = [];
      const cleanupFailures = [];
      let primaryError;
      try {
        const first = helper.ensureTestDataDir();
        createdDirs.push(first);
        const second = helper.ensureTestDataDir();
        if (first !== second) throw new Error('reuse failed');
        helper.restoreEnv();
        const third = helper.ensureTestDataDir();
        createdDirs.push(third);
        if (third === first) throw new Error('should create new after restore');
      } catch (error) {
        primaryError = error;
      } finally {
        for (const dir of createdDirs) {
          try {
            const cleanup = helper.cleanupTestDataDir(dir);
            if (cleanup.cleaned !== true) cleanupFailures.push({ dir, cleanup });
          } catch (error) {
            cleanupFailures.push({ dir, thrown: error });
          }
        }
      }
      if (primaryError || cleanupFailures.length) {
        console.error(JSON.stringify({ primaryError: primaryError && (primaryError.stack || primaryError.message), cleanupFailures: cleanupFailures.map(({ dir, cleanup, thrown }) => ({ dir, cleaned: cleanup?.cleaned, reason: cleanup?.reason, error: cleanup?.error && (cleanup.error.stack || cleanup.error.message), thrown: thrown && (thrown.stack || thrown.message) })) }, null, 2));
        process.exitCode = 1;
      } else console.log('ok');
    `;
    const result = await runNodeChild(script, { timeoutMs: NODE_CHILD_TIMEOUT_MS });
    expect(result.status, formatChildFailure(result, 'restore after reuse')).toBe(0);
    expect(result.stdout).toContain('ok');
  }, NODE_CHILD_TEST_TIMEOUT_MS);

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
    try {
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
      try {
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
      } finally { db.close(); }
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
    const result = await runChildVitest(childCode, { env: envOverrides });
    expect(result.status, formatChildFailure(result, 'sentinel child')).toBe(0);

    {
      const db = new Database(sentinelDbPath);
      try {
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
      } finally { db.close(); }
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

    } finally {
      try { fs.rmSync(fakeEnvRoot, { recursive: true, force: true }); } catch {}
    }
  }, VITEST_CHILD_TEST_TIMEOUT_MS);
});

describe('fail-safe early guard (before logger side effects)', () => {
  it('test marker без override не создаёт файлы в fallback root', async () => {
    const fakeEnvRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-fallback-guard-'));
    try {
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
    const res = await runNodeChild(script, { timeoutMs: NODE_CHILD_TIMEOUT_MS, env: { ...process.env, VITEST: '1', MULTIMANAGER_TEST_ISOLATION: '1', APPDATA: fakeEnvRoot, HOME: fakeEnvRoot, USERPROFILE: fakeEnvRoot } });
    expect(res.status, formatChildFailure(res, 'early DB guard')).toBe(0);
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
    } finally { try { fs.rmSync(fakeEnvRoot, { recursive: true, force: true }); } catch {} }
  }, NODE_CHILD_TEST_TIMEOUT_MS);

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
      const result = await runNodeChild(script, { timeoutMs: NODE_CHILD_TIMEOUT_MS });
      expect(result.status, formatChildFailure(result, 'logger guard')).toBe(0);
      expect(fs.existsSync(path.join(fakeEnvRoot, 'MultiManager'))).toBe(false);
    } finally { fs.rmSync(fakeEnvRoot, { recursive: true, force: true }); }
  }, NODE_CHILD_TEST_TIMEOUT_MS);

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
      const result = await runNodeChild(script, { timeoutMs: NODE_CHILD_TIMEOUT_MS });
      expect(result.status, formatChildFailure(result, 'extensions guard')).toBe(0);
      expect(fs.existsSync(path.join(fakeEnvRoot, 'MultiManager'))).toBe(false);
    } finally { fs.rmSync(fakeEnvRoot, { recursive: true, force: true }); }
  }, NODE_CHILD_TEST_TIMEOUT_MS);
});

describe('fail-safe', () => {
  it('test marker + отсутствующий MULTIMANAGER_DATA_DIR -> initDatabase бросает', async () => {
    const fakeEnvRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-missing-env-'));
    const dbAbs = path.resolve('src/db/index.js').replace(/\\/g, '\\\\');
    try {
    const script = `
      process.env.VITEST = '1';
      process.env.MULTIMANAGER_TEST_ISOLATION = '1';
      delete process.env.MULTIMANAGER_DATA_DIR;
      process.env.APPDATA = '${fakeEnvRoot.replace(/\\/g, '\\\\')}';
      process.env.HOME = '${fakeEnvRoot.replace(/\\/g, '\\\\')}';
      process.env.USERPROFILE = '${fakeEnvRoot.replace(/\\/g, '\\\\')}';
      try {
        const { initDatabase } = require('${dbAbs}');
        initDatabase();
        console.error('should have thrown');
        process.exit(1);
      } catch(e) {
        if (!/MULTIMANAGER_DATA_DIR/.test(e.message)) { console.error(e.message); process.exit(1); }
        process.exit(0);
      }
    `;
    const res = await runNodeChild(script, { timeoutMs: NODE_CHILD_TIMEOUT_MS, env: { ...process.env, VITEST: '1', MULTIMANAGER_TEST_ISOLATION: '1', APPDATA: fakeEnvRoot, HOME: fakeEnvRoot, USERPROFILE: fakeEnvRoot } });
    expect(res.status, formatChildFailure(res, 'missing override guard')).toBe(0);
    } finally { fs.rmSync(fakeEnvRoot, { recursive: true, force: true }); }
  }, NODE_CHILD_TEST_TIMEOUT_MS);

  it('test marker + относительный override -> ошибка', async () => {
    const fakeEnvRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-relative-env-'));
    const fakeCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-relative-cwd-'));
    const dbAbs = path.resolve('src/db/index.js').replace(/\\/g, '\\\\');
    try {
    const script = `
      process.env.VITEST = '1';
      process.env.MULTIMANAGER_TEST_ISOLATION = '1';
      process.env.MULTIMANAGER_DATA_DIR = 'relative/path';
      try {
        const { initDatabase } = require('${dbAbs}');
        initDatabase();
        console.error('should have thrown');
        process.exit(1);
      } catch(e) {
        if (!/absolute/.test(e.message)) { console.error(e.message); process.exit(1); }
        process.exit(0);
      }
    `;
    const res = await runNodeChild(script, { timeoutMs: NODE_CHILD_TIMEOUT_MS, cwd: fakeCwd, env: { ...process.env, VITEST: '1', MULTIMANAGER_TEST_ISOLATION: '1', MULTIMANAGER_DATA_DIR: 'relative/path', APPDATA: fakeEnvRoot, HOME: fakeEnvRoot, USERPROFILE: fakeEnvRoot } });
    expect(res.status, formatChildFailure(res, 'relative override guard')).toBe(0);
    } finally {
      fs.rmSync(fakeCwd, { recursive: true, force: true });
      fs.rmSync(fakeEnvRoot, { recursive: true, force: true });
    }
  }, NODE_CHILD_TEST_TIMEOUT_MS);

  it('test marker + override к fallback user path -> ошибка', async () => {
    const fakeEnvRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-fallback-'));
    try {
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
    const res = await runNodeChild(script, { timeoutMs: NODE_CHILD_TIMEOUT_MS, env: { ...process.env, VITEST: '1', MULTIMANAGER_TEST_ISOLATION: '1', MULTIMANAGER_DATA_DIR: fallbackDir, APPDATA: fakeEnvRoot, HOME: fakeEnvRoot, USERPROFILE: fakeEnvRoot } });
    expect(res.status, formatChildFailure(res, 'fallback collision guard')).toBe(0);
    } finally { try { fs.rmSync(fakeEnvRoot, { recursive: true, force: true }); } catch {} }
  }, NODE_CHILD_TEST_TIMEOUT_MS);

  it('test marker + безопасный абсолютный temp path -> БД создаётся', async () => {
    const safe = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-'));
    try {
    const script = `
      process.env.VITEST = '1';
      process.env.MULTIMANAGER_TEST_ISOLATION = '1';
      process.env.MULTIMANAGER_DATA_DIR = '${safe.replace(/\\/g, '\\\\')}';
      const { initDatabase, closeDatabase, getDbPath } = require('./src/db/index.js');
      try {
        const db = initDatabase();
        if (!db) throw new Error('db not created');
        const dbPath = getDbPath();
        if (!dbPath.includes('mm-test-')) throw new Error('dbPath not in temp: ' + dbPath);
        if (dbPath !== '${path.join(safe, 'app.db').replace(/\\/g, '\\\\')}') throw new Error('dbPath mismatch: ' + dbPath);
        if (!require('fs').existsSync(dbPath)) throw new Error('db file not exists');
        console.log('ok');
      } finally {
        closeDatabase();
      }
    `;
    const result = await runNodeChild(script, { timeoutMs: NODE_CHILD_TIMEOUT_MS, env: { ...process.env, VITEST: '1', MULTIMANAGER_TEST_ISOLATION: '1', MULTIMANAGER_DATA_DIR: safe } });
    expect(result.status, formatChildFailure(result, 'safe override guard')).toBe(0);
    } finally { try { fs.rmSync(safe, { recursive: true, force: true }); } catch {} }
  }, NODE_CHILD_TEST_TIMEOUT_MS);

  it('без test marker production fallback остаётся прежним', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-prod-fallback-'));
    try {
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
    const res = await runNodeChild(script, { timeoutMs: NODE_CHILD_TIMEOUT_MS });
    expect(res.status, formatChildFailure(res, 'production fallback')).toBe(0);
    expect(res.stdout).toContain('MultiManager');
    } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
  }, NODE_CHILD_TEST_TIMEOUT_MS);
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
    try {
      const result = await runChildVitest(code, { env: { MULTIMANAGER_DATA_DIR: inherited, INHERITED_DIR: inherited } });
      expect(result.status, formatChildFailure(result, 'ownership child')).toBe(0);
      const childDir = (result.stdout.match(/CHILD_DIR:(.+)/) || [])[1]?.trim();
      expect(childDir).toBeTruthy();
      expect(childDir).not.toBe(inherited);
      expect(fs.existsSync(parentDir)).toBe(true);
      expect(fs.existsSync(parentMarker)).toBe(true);
    } finally {
      try { fs.unlinkSync(parentMarker); } catch {}
    }
  }, VITEST_CHILD_TEST_TIMEOUT_MS);
});

describe('lifecycle: process handlers registered once per worker', () => {
  it('setupFiles не накапливает listeners при многократном вызове', async () => {
    const setupUrl = pathToFileURL(path.resolve('tests/setup/test-data-isolation.setup.js')).href;
    const helperAbs = path.resolve('tests/helpers/test-data-dir.js').replace(/\\/g, '/');
    const script = `
      (async () => {
        const beforeExit = process.listenerCount('exit');
        const beforeBeforeExit = process.listenerCount('beforeExit');
        const beforeSigInt = process.listenerCount('SIGINT');
        const beforeSigTerm = process.listenerCount('SIGTERM');
        await import('${setupUrl}');
        const midExit = process.listenerCount('exit');
        const midBeforeExit = process.listenerCount('beforeExit');
        await import('${setupUrl}?t=' + Date.now());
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
    const result = await runNodeChild(script, { args: ['--input-type=module', '-e', script], timeoutMs: NODE_CHILD_TIMEOUT_MS });
    expect(result.status, formatChildFailure(result, 'lifecycle listeners')).toBe(0);
    expect(result.stdout).toContain('ok');
  }, NODE_CHILD_TEST_TIMEOUT_MS);
});

describe('child supervisor regression', () => {
  it('supervisor завершается с diagnostic, когда kill callback не приходит', async () => {
    const child = new EventEmitter();
    child.pid = 424242;
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    const resultPromise = waitForChild(child, {
      timeoutMs: 10,
      teardownTimeoutMs: 30,
      killFn: () => new Promise(() => {}),
    });
    child.stdout.write('fake stdout');
    child.stderr.write('fake stderr');
    const result = await resultPromise;
    expect(result.state).toBe('timed_out_unclosed');
    expect(result.timedOut).toBe(true);
    expect(result.closed).toBe(false);
    expect(result.pid).toBe(424242);
    expect(result.killError?.message).toContain('did not settle');
    expect(formatChildFailure(result, 'missing kill callback')).toContain('fake stdout');
    expect(formatChildFailure(result, 'missing kill callback')).toContain('fake stderr');
  }, NODE_CHILD_TEST_TIMEOUT_MS);

  it('supervisor ожидает close после exit и не использует exitCode как подтверждение', async () => {
    const child = new EventEmitter();
    child.pid = 424243;
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    const resultPromise = waitForChild(child, { timeoutMs: 100, teardownTimeoutMs: 30 });
    let settled = false;
    resultPromise.then(() => { settled = true; });
    child.exitCode = 0;
    child.emit('exit', 0, null);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    child.emit('close', 0, null);
    const result = await resultPromise;
    expect(result.closed).toBe(true);
    expect(result.code).toBe(0);
    expect(result.state).toBe('completed');
  }, NODE_CHILD_TEST_TIMEOUT_MS);

  it('watchdog terminates a long-lived child and confirms close', async () => {
    const result = await runNodeChild('setInterval(() => {}, 1000);', {
      timeoutMs: 500,
      teardownTimeoutMs: 3000,
    });
    expect(result.timedOut, formatChildFailure(result, 'watchdog')).toBe(true);
    expect(result.closed, formatChildFailure(result, 'watchdog')).toBe(true);
    expect(result.pid).toBeTruthy();
    let alive = true;
    try { process.kill(result.pid, 0); } catch { alive = false; }
    expect(alive, formatChildFailure(result, 'watchdog process liveness')).toBe(false);
  }, NODE_CHILD_TEST_TIMEOUT_MS);

  it('удаляет owned data dir после подтверждённого close child process', async () => {
    const helperAbs = path.resolve('tests/helpers/test-data-dir.js').replace(/\\/g, '\\\\');
    const result = await runNodeChild(`
      const helper = require('${helperAbs}');
      const dir = helper.ensureTestDataDir();
      try { console.log('OWNED_DIR:' + dir); }
      finally {
        const cleanup = helper.cleanupTestDataDir(dir);
        if (cleanup.cleaned !== true) {
          console.error(JSON.stringify({ dir, cleaned: cleanup.cleaned, reason: cleanup.reason, error: cleanup.error && (cleanup.error.stack || cleanup.error.message) }));
          process.exitCode = 1;
        }
      }
    `, { timeoutMs: NODE_CHILD_TIMEOUT_MS });
    expect(result.closed, formatChildFailure(result, 'owned directory cleanup')).toBe(true);
    const ownedDir = (result.stdout.match(/OWNED_DIR:(.+)/) || [])[1]?.trim();
    expect(ownedDir).toBeTruthy();
    expect(fs.existsSync(ownedDir), formatChildFailure(result, 'owned directory cleanup', `ownedDir=${ownedDir}`)).toBe(false);
  }, NODE_CHILD_TEST_TIMEOUT_MS);

  it('включает сохранённый temp path в диагностику unclosed child', () => {
    const result = {
      pid: 12345,
      code: null,
      signal: null,
      timedOut: true,
      closed: false,
      state: 'timed_out_unclosed',
      spawnError: null,
      killError: new Error('termination failed'),
      stdout: 'child output',
      stderr: 'child error',
      tempPath: path.join(os.tmpdir(), 'mm-child-test-preserved'),
    };
    const message = formatChildFailure(result, 'unclosed child');
    expect(message).toContain(result.tempPath);
    expect(message).toContain('timedOut=true');
    expect(message).toContain('closed=false');
  });

  it('сохраняет temp project при unclosed child до диагностики', () => {
    const tempProject = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-child-preserved-'));
    const result = cleanupChildProject(tempProject, { closed: false });
    try {
      expect(fs.existsSync(tempProject)).toBe(true);
      expect(result.tempPath).toBe(tempProject);
      expect(formatChildFailure(result, 'unclosed project')).toContain(tempProject);
    } finally {
      fs.rmSync(tempProject, { recursive: true, force: true });
    }
  });

  it('сохраняет error и absolute path при ошибке удаления closed child', () => {
    const tempProject = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-child-delete-error-'));
    const deleteError = new Error('delete failed');
    try {
      const result = cleanupChildProject(tempProject, { closed: true }, () => { throw deleteError; });
      expect(result.cleanupError).toBe(deleteError);
      expect(result.tempPath).toBe(path.resolve(tempProject));
      expect(formatChildFailure(result, 'closed cleanup')).toContain(path.resolve(tempProject));
    } finally {
      fs.rmSync(tempProject, { recursive: true, force: true });
    }
  });

  it('считает silent delete ошибкой и сохраняет path', () => {
    const tempProject = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-child-silent-delete-'));
    try {
      const result = cleanupChildProject(tempProject, { closed: true }, () => {});
      expect(result.cleanupError).toBeInstanceOf(Error);
      expect(result.tempPath).toBe(path.resolve(tempProject));
    } finally {
      fs.rmSync(tempProject, { recursive: true, force: true });
    }
  });

  it('возвращает error и path при ошибке удаления null result', () => {
    const tempProject = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-child-null-delete-'));
    const deleteError = new Error('null delete failed');
    try {
      const result = cleanupChildProject(tempProject, null, () => { throw deleteError; });
      expect(result).toEqual({ cleaned: false, cleanupError: deleteError, tempPath: path.resolve(tempProject) });
    } finally {
      fs.rmSync(tempProject, { recursive: true, force: true });
    }
  });

  it('не вызывает delete для unclosed child', () => {
    const tempProject = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-child-no-delete-'));
    const rmSync = vi.fn();
    try {
      const result = cleanupChildProject(tempProject, { closed: false }, rmSync);
      expect(rmSync).not.toHaveBeenCalled();
      expect(result.tempPath).toBe(path.resolve(tempProject));
    } finally {
      fs.rmSync(tempProject, { recursive: true, force: true });
    }
  });
});

describe('entry points and CWD', () => {
  it('concurrent cleanup удаляет roots без child после preparation/spawn failure', async () => {
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-concurrent-prep-a-'));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-concurrent-prep-b-'));
    const barrier = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-concurrent-prep-barrier-'));
    const resources = [
      { label: 'A', root: rootA, child: null, supervisor: null, result: null },
      { label: 'B', root: rootB, child: null, supervisor: null, result: null },
    ];
    const finalized = await finalizeConcurrentChildren(resources, barrier);
    expect(finalized.cleanupErrors).toEqual([]);
    expect(finalized.barrierPath).toBeNull();
    expect(fs.existsSync(rootA)).toBe(false);
    expect(fs.existsSync(rootB)).toBe(false);
    expect(fs.existsSync(barrier)).toBe(false);
  }, VITEST_CHILD_TEST_TIMEOUT_MS);

  it('concurrent cleanup сохраняет root unclosed child и barrier, но удаляет closed peer', async () => {
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-concurrent-closed-'));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-concurrent-unclosed-'));
    const barrier = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-concurrent-barrier-'));
    const resources = [
      { label: 'A', root: rootA, child: { pid: 1 }, supervisor: null, result: { closed: true } },
      { label: 'B', root: rootB, child: { pid: 2 }, supervisor: null, result: { closed: false, pid: 2 } },
    ];
    try {
      const finalized = await finalizeConcurrentChildren(resources, barrier);
      expect(fs.existsSync(rootA)).toBe(false);
      expect(fs.existsSync(rootB)).toBe(true);
      expect(resources[1].result.tempPath).toBe(path.resolve(rootB));
      expect(finalized.barrierPath).toBe(path.resolve(barrier));
      expect(formatConcurrentFailure(resources, null, finalized.cleanupErrors, finalized.barrierPath)).toContain(path.resolve(rootB));
      expect(formatConcurrentFailure(resources, null, finalized.cleanupErrors, finalized.barrierPath)).toContain(path.resolve(barrier));
    } finally {
      fs.rmSync(rootB, { recursive: true, force: true });
      fs.rmSync(barrier, { recursive: true, force: true });
    }
  }, VITEST_CHILD_TEST_TIMEOUT_MS);

  it('concurrent cleanup пытается удалить все ресурсы после первой cleanup error', async () => {
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-concurrent-cleanup-a-'));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-concurrent-cleanup-b-'));
    const barrier = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-concurrent-cleanup-barrier-'));
    const failingRm = (target, options) => {
      if (path.resolve(target) === path.resolve(rootA)) throw new Error('root A cleanup failed');
      fs.rmSync(target, options);
    };
    const resources = [
      { label: 'A', root: rootA, child: { pid: 1 }, supervisor: null, result: { closed: true } },
      { label: 'B', root: rootB, child: { pid: 2 }, supervisor: null, result: { closed: true } },
    ];
    try {
      const finalized = await finalizeConcurrentChildren(resources, barrier, { rmSync: failingRm });
      expect(finalized.cleanupErrors).toHaveLength(1);
      expect(finalized.cleanupErrors[0].path).toBe(path.resolve(rootA));
      expect(fs.existsSync(rootB)).toBe(false);
      expect(fs.existsSync(barrier)).toBe(false);
    } finally {
      fs.rmSync(rootA, { recursive: true, force: true });
    }
  }, VITEST_CHILD_TEST_TIMEOUT_MS);

  it('concurrent cleanup продолжает roots после silent delete и сохраняет diagnostics', async () => {
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-concurrent-silent-a-'));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-concurrent-silent-b-'));
    const barrier = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-concurrent-silent-barrier-'));
    try {
      const finalized = await finalizeConcurrentChildren([
        { label: 'A', root: rootA, child: { pid: 1 }, result: { closed: true } },
        { label: 'B', root: rootB, child: { pid: 2 }, result: { closed: true } },
      ], barrier, { rmSync: (target, options) => { if (path.resolve(target) !== path.resolve(rootA)) fs.rmSync(target, options); } });
      expect(finalized.cleanupErrors).toHaveLength(1);
      expect(finalized.preservedPaths).toEqual([path.resolve(rootA)]);
      expect(fs.existsSync(rootB)).toBe(false);
      expect(fs.existsSync(barrier)).toBe(false);
    } finally {
      fs.rmSync(rootA, { recursive: true, force: true });
      fs.rmSync(rootB, { recursive: true, force: true });
      fs.rmSync(barrier, { recursive: true, force: true });
    }
  }, VITEST_CHILD_TEST_TIMEOUT_MS);

  it('CWD preparation failure удаляет root без child', () => {
    const externalCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-cwd-preparation-'));
    const cleanupResult = cleanupChildProject(externalCwd, null);
    expect(cleanupResult.cleaned).toBe(true);
    expect(fs.existsSync(externalCwd)).toBe(false);
  });

  it('runChildVitest показывает preparation и cleanup failure вместе', async () => {
    const tempProject = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-child-preparation-'));
    try {
      await expect(runChildVitest('ignored', {
        mkdtempSync: () => tempProject,
        writeFileSync: () => { throw new Error('preparation failed'); },
        rmSync: () => { throw new Error('cleanup failed'); },
      })).rejects.toThrow(/preparation and cleanup failed/);
      await expect(runChildVitest('ignored', {
        mkdtempSync: () => tempProject,
        writeFileSync: () => { throw new Error('preparation failed'); },
        rmSync: () => { throw new Error('cleanup failed'); },
      })).rejects.toThrow(tempProject);
    } finally {
      fs.rmSync(tempProject, { recursive: true, force: true });
    }
  }, VITEST_CHILD_TEST_TIMEOUT_MS);

  it('параллельные процессы используют разные SQLite paths (concurrent spawn)', async () => {
    const dataDirAbs2 = path.resolve('src/core/data-dir.js').replace(/\\/g, '\\\\');
    let readyBarrier;
    let codeA;
    let codeB;
    let preservedPaths = [];
    let barrierPath = null;
    let tmpRootA;
    let tmpRootB;
    let resultA;
    let resultB;
    let procA;
    let procB;
    let supervisorA;
    let supervisorB;
    let primaryError;
    let cleanupErrors = [];
    try {
      readyBarrier = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-barrier-'));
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
      codeA = codeTemplate('A');
      codeB = codeTemplate('B');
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
      supervisorA = waitForChild(procA, { timeoutMs: VITEST_CHILD_TIMEOUT_MS, teardownTimeoutMs: TEARDOWN_TIMEOUT_MS });
      procB = spawn(process.execPath, [vitestBin, 'run', fileB, '--config', configB], { env, stdio: 'pipe', cwd: tmpRootB });
      supervisorB = waitForChild(procB, { timeoutMs: VITEST_CHILD_TIMEOUT_MS, teardownTimeoutMs: TEARDOWN_TIMEOUT_MS });
      [resultA, resultB] = await Promise.all([
        supervisorA,
        supervisorB,
      ]);
    } catch (error) {
      primaryError = error;
    } finally {
      const resources = [
        { child: procA, supervisor: supervisorA, result: resultA, label: 'A', root: tmpRootA },
        { child: procB, supervisor: supervisorB, result: resultB, label: 'B', root: tmpRootB },
      ];
      const finalized = await finalizeConcurrentChildren(resources, readyBarrier);
      [resultA, resultB] = resources.map(({ result }) => result);
      cleanupErrors = finalized.cleanupErrors;
      preservedPaths = finalized.preservedPaths;
      barrierPath = finalized.barrierPath;
    }
    const resources = [
      { label: 'A', result: resultA },
      { label: 'B', result: resultB },
    ];
    const lifecycleFailed = resources.some(({ result }) => !result || result.closed !== true || result.killError || result.cleanupError || result.code !== 0);
    if (primaryError || lifecycleFailed || cleanupErrors.length || preservedPaths.length || barrierPath) {
      throw new Error(formatConcurrentFailure(resources, primaryError, cleanupErrors, barrierPath, preservedPaths));
    }
    expect(resultA?.code, formatChildFailure(resultA, 'concurrent child A')).toBe(0);
    expect(resultB?.code, formatChildFailure(resultB, 'concurrent child B')).toBe(0);
    const dirA = (resultA.stdout.match(/DIR_A:(.+)/) || [])[1]?.trim();
    const dirB = (resultB.stdout.match(/DIR_B:(.+)/) || [])[1]?.trim();
    expect(dirA).toBeTruthy();
    expect(dirB).toBeTruthy();
    expect(dirA).not.toBe(dirB);
  }, VITEST_CHILD_TEST_TIMEOUT_MS);

  it('путь не зависит от process.cwd() - реальный внешний cwd', async () => {
    const dataDirAbs3 = path.resolve('src/core/data-dir.js').replace(/\\/g, '\\\\');
    const externalCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-cwd-test-'));
    let result;
    let primaryError;
    let cleanupError;
    let cleanupPath = null;
    try {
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
    result = await runNodeChild('', {
      args: [vitestBin, 'run', testFile, '--config', tempConfig, '--reporter', 'verbose'],
      env: { ...process.env },
      timeoutMs: VITEST_CHILD_TIMEOUT_MS,
      teardownTimeoutMs: TEARDOWN_TIMEOUT_MS,
      cwd: externalCwd,
    });
    } catch (error) {
      primaryError = error;
    } finally {
      const cleanupResult = cleanupChildProject(externalCwd, result);
      cleanupError = cleanupResult.cleanupError || null;
      cleanupPath = cleanupResult.tempPath || null;
      if (result) {
        if (cleanupError) result.cleanupError = cleanupError;
        if (cleanupResult.tempPath) result.tempPath = cleanupResult.tempPath;
      }
    }
    if (primaryError || cleanupError || !result?.closed || result?.code !== 0) {
      const childError = primaryError || (result?.code !== 0
        ? new Error(`External CWD child exited with code ${result?.code ?? 'null'}`)
        : null);
      const errors = [childError, cleanupError].filter(Boolean);
      const message = [
        'External CWD lifecycle failed',
        childError && `primaryError=${childError.stack || childError.message}`,
        formatChildFailure(result, 'external cwd cleanup'),
        cleanupError && `cleanupError=${cleanupError.stack || cleanupError.message}`,
        cleanupPath && `tempPath=${cleanupPath}`,
        result?.tempPath && `preservedPath=${result.tempPath}`,
      ].filter(Boolean).join('\n');
      throw new AggregateError(
        errors,
        message,
      );
    }
    expect(result.status, formatChildFailure(result, 'external cwd Vitest')).toBe(0);
    expect(result.stdout).toContain('CWD:' + externalCwd);
  }, VITEST_CHILD_TEST_TIMEOUT_MS);
});
