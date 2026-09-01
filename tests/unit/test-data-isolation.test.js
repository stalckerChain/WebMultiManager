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
  cleanupTestDataDir,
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
    ...(result?.preservedPaths || []).map((preservedPath) => `preservedPath=${preservedPath}`),
    extra,
  ].filter(Boolean).join('\n');
}

function cleanupTrackedPaths(entries, rmSync = fs.rmSync) {
  const cleanupErrors = [];
  const preservedPaths = [];
  for (const entry of entries) {
    if (!entry?.path) continue;
    const absolutePath = path.resolve(entry.path);
    const pathResult = entry.result
      ? { closed: entry.result.closed }
      : null;
    try {
      const cleanup = cleanupChildProject(absolutePath, pathResult, rmSync);
      if (cleanup.cleanupError) {
        cleanupErrors.push({ label: entry.label, error: cleanup.cleanupError, path: absolutePath });
        if (entry.result && !entry.result.cleanupError) entry.result.cleanupError = cleanup.cleanupError;
      }
      if (cleanup.tempPath) {
        if (entry.result && !entry.result.tempPath) entry.result.tempPath = cleanup.tempPath;
        if (!preservedPaths.includes(cleanup.tempPath)) preservedPaths.push(cleanup.tempPath);
      }
    } catch (error) {
      cleanupErrors.push({ label: entry.label, error, path: absolutePath });
    }
  }
  return { cleanupErrors, preservedPaths };
}

function finalizeChildLifecycle({ context, result, primaryError, paths = [], rmSync = fs.rmSync }) {
  const suppliedPaths = paths.map((entry) => ({ ...entry, path: entry?.path ? path.resolve(entry.path) : null }));
  const tracked = cleanupTrackedPaths(suppliedPaths.map((entry) => ({ ...entry, result })), rmSync);
  if (result) result.preservedPaths = [...tracked.preservedPaths];
  const childFailed = result && (result.spawnError || result.closed !== true || result.code !== 0 || result.killError);
  const childFailureError = childFailed || (!result && !primaryError)
    ? new Error(formatChildFailure(result, context)) : null;
  const causes = [...new Set([
    primaryError,
    childFailureError,
    result?.spawnError,
    result?.killError,
    ...tracked.cleanupErrors.map(({ error }) => error),
  ].filter(Boolean))];
  const diagnostics = [
    formatChildFailure(result, context),
    primaryError && `primaryError=${primaryError.stack || primaryError.message}`,
    ...suppliedPaths.map(({ label, path: suppliedPath }) => `resourcePath=${label}:${suppliedPath}`),
    ...tracked.cleanupErrors.map(({ label, error, path: cleanupPath }) => `${label} cleanupError=${error.stack || error.message} path=${cleanupPath}`),
    ...tracked.preservedPaths.map((preservedPath) => `preservedPath=${preservedPath}`),
  ].filter(Boolean).join('\n');
  return { ...tracked, error: causes.length || tracked.preservedPaths.length ? new AggregateError(causes, diagnostics) : null };
}

function cleanupOwnedDirs(dirs, cleanupFn) {
  const failures = [];
  for (const dir of dirs) {
    try {
      const cleanup = cleanupFn(dir);
      if (cleanup.cleaned !== true) failures.push({ dir, cleanup });
    } catch (error) {
      failures.push({ dir, thrown: error });
    }
  }
  return failures;
}

function startConcurrentChildren(resources, spawnFn, superviseFn) {
  resources[0].child = spawnFn(resources[0]);
  resources[0].supervisor = superviseFn(resources[0].child, resources[0]);
  resources[1].child = spawnFn(resources[1]);
  resources[1].supervisor = superviseFn(resources[1].child, resources[1]);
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
    killFn: options.killFn,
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
      killFn: options.killFn,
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
    const aggregateError = new AggregateError(
      [primaryError, cleanupError],
      `Child Vitest preparation and cleanup failed\nprimaryError=${primaryError.stack || primaryError.message}\ncleanupError=${cleanupError.stack || cleanupError.message}\ntempPath=${path.resolve(tmpTestDir)}`,
    );
    if (result) aggregateError.childResult = result;
    throw aggregateError;
  }
  if (primaryError) {
    if (result) primaryError.childResult = result;
    throw primaryError;
  }
  if (cleanupError && result?.code === 0) {
    const error = new Error(formatChildFailure(result, 'child project cleanup'));
    error.childResult = result;
    throw error;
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

  const tracked = cleanupTrackedPaths(resources.map((resource) => ({
    label: resource.label, path: resource.root, result: resource.result,
  })), rmSync);
  cleanupErrors.push(...tracked.cleanupErrors);
  tracked.preservedPaths.forEach(preserve);

  const created = resources.filter(({ child }) => child);
  const allCreatedChildrenClosed = created.every(({ result }) => result?.closed === true);
  let barrierPath = null;
  if (readyBarrier) {
    const barrierCleanup = cleanupTrackedPaths([{ label: 'barrier', path: readyBarrier,
      result: allCreatedChildrenClosed ? null : { closed: false } }], rmSync);
    cleanupErrors.push(...barrierCleanup.cleanupErrors);
    barrierCleanup.preservedPaths.forEach(preserve);
    if (barrierCleanup.preservedPaths.length) barrierPath = barrierCleanup.preservedPaths[0];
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
  // Generic cleanup is only for fixtures never passed to a real OS child.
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
      try { cleanupTestDataDir(d); } catch { /* Best-effort cleanup for synthetic fixtures. */ }
      try { if (fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true }); } catch { /* Best-effort cleanup for synthetic fixtures. */ }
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
    let customDir = null;
    let result = null;
    let primaryError = null;
    let lifecycle = null;
    const scriptTemplate = `
      const helper = require('${helperAbs}');
      ${cleanupOwnedDirs.toString()}
      const fs = require('fs');
      const customDir = '__CUSTOM_DIR__';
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
        cleanupFailures.push(...cleanupOwnedDirs(createdDirs, (dir) => helper.cleanupTestDataDir(dir)));
      }
      if (primaryError || cleanupFailures.length) {
        console.error(JSON.stringify({ primaryError: primaryError && (primaryError.stack || primaryError.message), cleanupFailures: cleanupFailures.map(({ dir, cleanup, thrown }) => ({ dir, cleaned: cleanup?.cleaned, reason: cleanup?.reason, error: cleanup?.error && (cleanup.error.stack || cleanup.error.message), thrown: thrown && (thrown.stack || thrown.message) })) }, null, 2));
        process.exitCode = 1;
      } else console.log('ok');
    `;
    try {
      customDir = fs.mkdtempSync(path.join(os.tmpdir(), TEST_DATA_DIR_PREFIX));
      const script = scriptTemplate.replace('__CUSTOM_DIR__', customDir.replace(/\\/g, '\\\\'));
      result = await runNodeChild(script, { env: { ...process.env, MULTIMANAGER_DATA_DIR: customDir }, timeoutMs: NODE_CHILD_TIMEOUT_MS });
      if (result.closed === true && result.code === 0 && !result.spawnError && !result.killError) {
        expect(result.status, formatChildFailure(result, 'restore explicit env')).toBe(0);
        expect(result.stdout).toContain('ok');
        expect(process.env.MULTIMANAGER_DATA_DIR).not.toBe(customDir);
        expect(isSafeTestDir(process.env.MULTIMANAGER_DATA_DIR)).toBe(true);
      }
    } catch (error) {
      if (!result && error?.childResult) result = error.childResult;
      primaryError = error;
    } finally {
      lifecycle = finalizeChildLifecycle({ context: 'restore explicit env', result, primaryError,
        paths: [{ label: 'customDir', path: customDir }] });
    }
    if (lifecycle.error) throw lifecycle.error;
  }, NODE_CHILD_TEST_TIMEOUT_MS);

  it('восстанавливает исходное отсутствие env через restoreEnv()', async () => {
    const helperAbs = path.resolve('tests/helpers/test-data-dir.js').replace(/\\/g, '/');
    const script = `
      const helper = require('${helperAbs}');
      ${cleanupOwnedDirs.toString()}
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
        cleanupFailures.push(...cleanupOwnedDirs(createdDirs, (dir) => helper.cleanupTestDataDir(dir)));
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
      ${cleanupOwnedDirs.toString()}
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
        cleanupFailures.push(...cleanupOwnedDirs(createdDirs, (dir) => helper.cleanupTestDataDir(dir)));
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
    let fakeEnvRoot = null;
    let result = null;
    let primaryError = null;
    let lifecycle = null;
    try {
    fakeEnvRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-sentinel-env-'));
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
      try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch { /* Snapshot validation below detects any unsafe DB state. */ }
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
    result = await runChildVitest(childCode, { env: envOverrides });
    if (result.closed === true && result.code === 0 && !result.spawnError && !result.killError) {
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

    }
    } catch (error) {
      if (!result && error?.childResult) result = error.childResult;
      primaryError = error;
    } finally {
      lifecycle = finalizeChildLifecycle({ context: 'sentinel child', result, primaryError, paths: [{ label: 'fakeEnvRoot', path: fakeEnvRoot }] });
    }
    if (lifecycle?.error) throw lifecycle.error;
  }, VITEST_CHILD_TEST_TIMEOUT_MS);
});

describe('fail-safe early guard (before logger side effects)', () => {
  it('test marker без override не создаёт файлы в fallback root', async () => {
    let fakeEnvRoot = null;
    let res;
    let primaryError = null;
    let lifecycle;
    try {
    fakeEnvRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-fallback-guard-'));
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
    res = await runNodeChild(script, { timeoutMs: NODE_CHILD_TIMEOUT_MS, env: { ...process.env, VITEST: '1', MULTIMANAGER_TEST_ISOLATION: '1', APPDATA: fakeEnvRoot, HOME: fakeEnvRoot, USERPROFILE: fakeEnvRoot } });
    if (res.closed !== true || res.code !== 0 || res.spawnError || res.killError) throw new Error(formatChildFailure(res, 'early DB guard'));
    expect(res.status, formatChildFailure(res, 'early DB guard')).toBe(0);
    // Verify no files were created in fallback root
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
    } catch (error) {
      if (!res && error?.childResult) res = error.childResult;
      primaryError = error;
    } finally {
      lifecycle = finalizeChildLifecycle({ context: 'early DB guard', result: res, primaryError, paths: [{ label: 'fakeEnvRoot', path: fakeEnvRoot }] });
    }
    if (lifecycle.error) throw lifecycle.error;
  }, NODE_CHILD_TEST_TIMEOUT_MS);

  it('прямой импорт logger без override завершается до создания fallback root', async () => {
    let fakeEnvRoot = null;
    let result;
    let primaryError = null;
    let lifecycle;
    try {
      fakeEnvRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-logger-guard-'));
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
      result = await runNodeChild(script, { timeoutMs: NODE_CHILD_TIMEOUT_MS });
      if (result.closed !== true || result.code !== 0 || result.spawnError || result.killError) throw new Error(formatChildFailure(result, 'logger guard'));
      expect(result.status, formatChildFailure(result, 'logger guard')).toBe(0);
      expect(fs.existsSync(path.join(fakeEnvRoot, 'MultiManager'))).toBe(false);
    } catch (error) {
      if (!result && error?.childResult) result = error.childResult;
      primaryError = error;
    } finally {
      lifecycle = finalizeChildLifecycle({ context: 'logger guard', result, primaryError, paths: [{ label: 'fakeEnvRoot', path: fakeEnvRoot }] });
    }
    if (lifecycle.error) throw lifecycle.error;
  }, NODE_CHILD_TEST_TIMEOUT_MS);

  it('импорт extensions без override завершается до создания fallback root', async () => {
    let fakeEnvRoot = null;
    let result;
    let primaryError = null;
    let lifecycle;
    try {
      fakeEnvRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-extensions-guard-'));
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
      result = await runNodeChild(script, { timeoutMs: NODE_CHILD_TIMEOUT_MS });
      if (result.closed !== true || result.code !== 0 || result.spawnError || result.killError) throw new Error(formatChildFailure(result, 'extensions guard'));
      expect(result.status, formatChildFailure(result, 'extensions guard')).toBe(0);
      expect(fs.existsSync(path.join(fakeEnvRoot, 'MultiManager'))).toBe(false);
    } catch (error) {
      if (!result && error?.childResult) result = error.childResult;
      primaryError = error;
    } finally {
      lifecycle = finalizeChildLifecycle({ context: 'extensions guard', result, primaryError, paths: [{ label: 'fakeEnvRoot', path: fakeEnvRoot }] });
    }
    if (lifecycle.error) throw lifecycle.error;
  }, NODE_CHILD_TEST_TIMEOUT_MS);
});

describe('fail-safe', () => {
  it('test marker + отсутствующий MULTIMANAGER_DATA_DIR -> initDatabase бросает', async () => {
    let fakeEnvRoot = null;
    const dbAbs = path.resolve('src/db/index.js').replace(/\\/g, '\\\\');
    let res = null;
    let primaryError = null;
    let lifecycle = null;
    try {
    fakeEnvRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-missing-env-'));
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
    res = await runNodeChild(script, { timeoutMs: NODE_CHILD_TIMEOUT_MS, env: { ...process.env, VITEST: '1', MULTIMANAGER_TEST_ISOLATION: '1', APPDATA: fakeEnvRoot, HOME: fakeEnvRoot, USERPROFILE: fakeEnvRoot } });
    if (res.closed !== true || res.code !== 0 || res.spawnError || res.killError) throw new Error(formatChildFailure(res, 'missing override guard'));
    expect(res.status, formatChildFailure(res, 'missing override guard')).toBe(0);
    } catch (error) {
      if (!res && error?.childResult) res = error.childResult;
      primaryError = error;
    } finally {
      lifecycle = finalizeChildLifecycle({ context: 'missing override guard', result: res, primaryError, paths: [{ label: 'fakeEnvRoot', path: fakeEnvRoot }] });
    }
    if (lifecycle.error) throw lifecycle.error;
  }, NODE_CHILD_TEST_TIMEOUT_MS);

  it('test marker + относительный override -> ошибка', async () => {
    let fakeEnvRoot = null;
    let fakeCwd = null;
    const dbAbs = path.resolve('src/db/index.js').replace(/\\/g, '\\\\');
    let res = null;
    let primaryError = null;
    let lifecycle = null;
    try {
    fakeEnvRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-relative-env-'));
    fakeCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-relative-cwd-'));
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
    res = await runNodeChild(script, { timeoutMs: NODE_CHILD_TIMEOUT_MS, cwd: fakeCwd, env: { ...process.env, VITEST: '1', MULTIMANAGER_TEST_ISOLATION: '1', MULTIMANAGER_DATA_DIR: 'relative/path', APPDATA: fakeEnvRoot, HOME: fakeEnvRoot, USERPROFILE: fakeEnvRoot } });
    if (res.closed !== true || res.code !== 0 || res.spawnError || res.killError) throw new Error(formatChildFailure(res, 'relative override guard'));
    expect(res.status, formatChildFailure(res, 'relative override guard')).toBe(0);
    } catch (error) {
      if (!res && error?.childResult) res = error.childResult;
      primaryError = error;
    } finally {
      lifecycle = finalizeChildLifecycle({ context: 'relative override guard', result: res, primaryError, paths: [
        { label: 'fakeEnvRoot', path: fakeEnvRoot }, { label: 'fakeCwd', path: fakeCwd },
      ] });
    }
    if (lifecycle.error) throw lifecycle.error;
  }, NODE_CHILD_TEST_TIMEOUT_MS);

  it('test marker + override к fallback user path -> ошибка', async () => {
    let fakeEnvRoot = null;
    let res = null;
    let primaryError = null;
    let lifecycle = null;
    try {
    fakeEnvRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-fallback-'));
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
    res = await runNodeChild(script, { timeoutMs: NODE_CHILD_TIMEOUT_MS, env: { ...process.env, VITEST: '1', MULTIMANAGER_TEST_ISOLATION: '1', MULTIMANAGER_DATA_DIR: fallbackDir, APPDATA: fakeEnvRoot, HOME: fakeEnvRoot, USERPROFILE: fakeEnvRoot } });
    if (res.closed !== true || res.code !== 0 || res.spawnError || res.killError) throw new Error(formatChildFailure(res, 'fallback collision guard'));
    expect(res.status, formatChildFailure(res, 'fallback collision guard')).toBe(0);
    } catch (error) {
      if (!res && error?.childResult) res = error.childResult;
      primaryError = error;
    } finally {
      lifecycle = finalizeChildLifecycle({ context: 'fallback collision guard', result: res, primaryError, paths: [{ label: 'fakeEnvRoot', path: fakeEnvRoot }] });
    }
    if (lifecycle.error) throw lifecycle.error;
  }, NODE_CHILD_TEST_TIMEOUT_MS);

  it('test marker + безопасный абсолютный temp path -> БД создаётся', async () => {
    let safe = null;
    let result = null;
    let primaryError = null;
    let lifecycle = null;
    try {
    safe = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-'));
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
    result = await runNodeChild(script, { timeoutMs: NODE_CHILD_TIMEOUT_MS, env: { ...process.env, VITEST: '1', MULTIMANAGER_TEST_ISOLATION: '1', MULTIMANAGER_DATA_DIR: safe } });
    if (result.closed !== true || result.code !== 0 || result.spawnError || result.killError) throw new Error(formatChildFailure(result, 'safe override guard'));
    expect(result.status, formatChildFailure(result, 'safe override guard')).toBe(0);
    } catch (error) {
      if (!result && error?.childResult) result = error.childResult;
      primaryError = error;
    } finally {
      lifecycle = finalizeChildLifecycle({ context: 'safe override guard', result, primaryError, paths: [{ label: 'safe', path: safe }] });
    }
    if (lifecycle.error) throw lifecycle.error;
  }, NODE_CHILD_TEST_TIMEOUT_MS);

  it('без test marker production fallback остаётся прежним', async () => {
    let tmp = null;
    let res = null;
    let primaryError = null;
    let lifecycle = null;
    try {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-prod-fallback-'));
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
    res = await runNodeChild(script, { timeoutMs: NODE_CHILD_TIMEOUT_MS });
    if (res.closed !== true || res.code !== 0 || res.spawnError || res.killError) throw new Error(formatChildFailure(res, 'production fallback'));
    expect(res.status, formatChildFailure(res, 'production fallback')).toBe(0);
    expect(res.stdout).toContain('MultiManager');
    } catch (error) {
      if (!res && error?.childResult) res = error.childResult;
      primaryError = error;
    } finally {
      lifecycle = finalizeChildLifecycle({ context: 'production fallback', result: res, primaryError, paths: [{ label: 'tmp', path: tmp }] });
    }
    if (lifecycle.error) throw lifecycle.error;
  }, NODE_CHILD_TEST_TIMEOUT_MS);
});

describe('ownership: inherited temp dir not reused', () => {
  it('child с унаследованным mm-test-* выбирает другой каталог и не удаляет parent', async () => {
    let parentDir = null;
    let parentMarker = null;
    let result = null;
    let primaryError = null;
    let lifecycle = null;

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
      parentDir = fs.mkdtempSync(path.join(os.tmpdir(), TEST_DATA_DIR_PREFIX));
      parentMarker = path.join(parentDir, 'parent-marker.txt');
      fs.writeFileSync(parentMarker, 'parent');
      const inherited = parentDir;
      result = await runChildVitest(code, { env: { MULTIMANAGER_DATA_DIR: inherited, INHERITED_DIR: inherited } });
      if (result.closed === true && result.code === 0 && !result.spawnError && !result.killError) {
        expect(result.status, formatChildFailure(result, 'ownership child')).toBe(0);
        const childDir = (result.stdout.match(/CHILD_DIR:(.+)/) || [])[1]?.trim();
        expect(childDir).toBeTruthy();
        expect(childDir).not.toBe(inherited);
        expect(fs.existsSync(parentDir)).toBe(true);
        expect(fs.existsSync(parentMarker)).toBe(true);
      }
    } catch (error) {
      if (!result && error?.childResult) result = error.childResult;
      primaryError = error;
    } finally {
      lifecycle = finalizeChildLifecycle({ context: 'ownership child', result, primaryError,
        paths: [{ label: 'foreignParentDir', path: parentDir }] });
    }
    if (lifecycle.error) throw lifecycle.error;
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

  it.each(['resolve', 'reject'])('supervisor не меняет settled result после позднего kill: %s', async (mode) => {
    const child = new EventEmitter();
    child.pid = 424244;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    let settleKill;
    const resultPromise = waitForChild(child, {
      timeoutMs: 5,
      teardownTimeoutMs: 20,
      killFn: () => new Promise((resolve, reject) => { settleKill = mode === 'resolve' ? resolve : reject; }),
    });
    let settlementCount = 0;
    resultPromise.then(() => { settlementCount += 1; });
    const result = await resultPromise;
    const snapshot = structuredClone(result);
    settleKill(mode === 'resolve' ? { killError: new Error('late kill') } : new Error('late kill'));
    await new Promise((resolve) => queueMicrotask(() => queueMicrotask(resolve)));
    expect(result).toEqual(snapshot);
    expect(settlementCount).toBe(1);
  }, NODE_CHILD_TEST_TIMEOUT_MS);

  it('supervisor безопасно игнорирует error после close', async () => {
    const child = new EventEmitter();
    child.pid = 424245;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    const resultPromise = waitForChild(child, { timeoutMs: 100, teardownTimeoutMs: 30 });
    child.emit('close', 0, null);
    const result = await resultPromise;
    const snapshot = structuredClone(result);
    expect(() => child.emit('error', new Error('late error'))).not.toThrow();
    await new Promise((resolve) => queueMicrotask(resolve));
    expect(result).toEqual(snapshot);
    expect(result.spawnError).toBeNull();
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

  it('cleanupTrackedPaths сохраняет все paths одного unclosed child', () => {
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-tracked-a-'));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-tracked-b-'));
    try {
      const result = { closed: false };
      const tracked = cleanupTrackedPaths([
        { label: 'A', path: rootA, result }, { label: 'B', path: rootB, result },
      ]);
      expect(tracked.cleanupErrors).toEqual([]);
      expect(tracked.preservedPaths).toEqual([path.resolve(rootA), path.resolve(rootB)]);
      expect(fs.existsSync(rootA)).toBe(true);
      expect(fs.existsSync(rootB)).toBe(true);
    } finally {
      fs.rmSync(rootA, { recursive: true, force: true });
      fs.rmSync(rootB, { recursive: true, force: true });
    }
  });

  it('cleanupTrackedPaths продолжает closed paths после ошибки первого cleanup', () => {
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-tracked-closed-a-'));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-tracked-closed-b-'));
    const deleteError = new Error('first closed cleanup failed');
    const sharedResult = { closed: true, code: 0 };
    try {
      const tracked = cleanupTrackedPaths([
        { label: 'A', path: rootA, result: sharedResult },
        { label: 'B', path: rootB, result: sharedResult },
      ], (target, options) => {
        if (path.resolve(target) === path.resolve(rootA)) throw deleteError;
        fs.rmSync(target, options);
      });
      expect(tracked.cleanupErrors).toEqual([expect.objectContaining({ label: 'A', error: deleteError, path: path.resolve(rootA) })]);
      expect(fs.existsSync(rootA)).toBe(true);
      expect(fs.existsSync(rootB)).toBe(false);
      expect(sharedResult.cleanupError).toBe(deleteError);
      expect(sharedResult.tempPath).toBe(path.resolve(rootA));
    } finally {
      for (const root of [rootA, rootB]) if (fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('finalizeChildLifecycle агрегирует primary и cleanup errors', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-finalize-'));
    const primaryError = new Error('primary failure');
    try {
      const lifecycle = finalizeChildLifecycle({
        context: 'finalize regression',
        result: { closed: true, code: 0, pid: 1, stdout: '', stderr: '' },
        primaryError,
        paths: [{ label: 'root', path: root }],
        rmSync: () => { throw new Error('cleanup failure'); },
      });
      expect(lifecycle.error).toBeInstanceOf(AggregateError);
      expect(lifecycle.error.errors).toHaveLength(2);
      expect(lifecycle.error.message).toContain('primary failure');
      expect(lifecycle.error.message).toContain(path.resolve(root));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  describe('finalizeChildLifecycle / External CWD branches', () => {
    it('preparation error удаляет root и сохраняет primary cause', () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-finalizer-prep-'));
      const primaryError = new Error('preparation failure');
      try {
        const lifecycle = finalizeChildLifecycle({ context: 'External CWD preparation', result: null, primaryError,
          paths: [{ label: 'externalCwd', path: root }] });
        expect(lifecycle.error.errors).toContain(primaryError);
        expect(lifecycle.error.message).toContain('External CWD preparation');
        expect(lifecycle.error.message).toContain('preparation failure');
        expect(lifecycle.error.message).toContain(path.resolve(root));
        expect(fs.existsSync(root)).toBe(false);
      } finally { if (fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true }); }
    });

    it('unclosed child сохраняет root и diagnostics', () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-finalizer-unclosed-'));
      try {
        const result = { pid: 7, code: null, closed: false, timedOut: true, state: 'timed_out_unclosed', killError: new Error('kill failed') };
        const rmSync = vi.fn();
        const lifecycle = finalizeChildLifecycle({ context: 'External CWD unclosed', result, paths: [{ label: 'externalCwd', path: root }], rmSync });
        expect(rmSync).not.toHaveBeenCalled();
        expect(lifecycle.preservedPaths).toEqual([path.resolve(root)]);
        expect(result.preservedPaths).toEqual([path.resolve(root)]);
        expect(lifecycle.error.message).toContain('closed=false');
        expect(lifecycle.error.message).toContain('timed_out_unclosed');
        expect(lifecycle.error.message).toContain(path.resolve(root));
        expect(fs.existsSync(root)).toBe(true);
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    });

    it('closed non-zero child удаляет root и создаёт child failure', () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-finalizer-nonzero-'));
      try {
        const result = { pid: 8, code: 1, closed: true, stdout: 'stdout failure', stderr: 'stderr failure' };
        const lifecycle = finalizeChildLifecycle({ context: 'External CWD non-zero', result, paths: [{ label: 'externalCwd', path: root }] });
        expect(lifecycle.error).toBeInstanceOf(AggregateError);
        expect(lifecycle.error.message).toContain('status=1');
        expect(lifecycle.error.message).toContain('stdout failure');
        expect(lifecycle.error.message).toContain('stderr failure');
        expect(lifecycle.error.errors.some((error) => error.message.includes('External CWD non-zero'))).toBe(true);
        expect(fs.existsSync(root)).toBe(false);
      } finally { if (fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true }); }
    });

    it('primary и delete failure сохраняются как exact causes', () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-finalizer-delete-'));
      const primaryError = new Error('primary exact');
      const cleanupError = new Error('cleanup exact');
      try {
        const lifecycle = finalizeChildLifecycle({ context: 'External CWD cleanup', result: { pid: 9, code: 0, closed: true }, primaryError,
          paths: [{ label: 'externalCwd', path: root }], rmSync: () => { throw cleanupError; } });
        expect(lifecycle.error.errors).toEqual(expect.arrayContaining([primaryError, cleanupError]));
        expect(lifecycle.error.message).toContain(path.resolve(root));
        expect(lifecycle.error.message).toContain('primary exact');
        expect(lifecycle.error.message).toContain('cleanup exact');
        expect(fs.existsSync(root)).toBe(true);
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    });

    it('full success удаляет root без error', () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-finalizer-success-'));
      const lifecycle = finalizeChildLifecycle({ context: 'External CWD success', result: { pid: 10, code: 0, closed: true }, paths: [{ label: 'externalCwd', path: root }] });
      expect(lifecycle).toMatchObject({ cleanupErrors: [], preservedPaths: [], error: null });
      expect(fs.existsSync(root)).toBe(false);
    });
  });

  it('cleanupOwnedDirs продолжает работу после thrown и returned failures', () => {
    const dirs = ['one', 'two', 'three'];
    const calls = [];
    const failures = cleanupOwnedDirs(dirs, (dir) => {
      calls.push(dir);
      if (dir === 'one') throw new Error('first cleanup failed');
      if (dir === 'three') return { cleaned: false, reason: 'injected' };
      return { cleaned: true };
    });
    expect(calls).toEqual(dirs);
    expect(failures).toHaveLength(2);
    expect(failures[0].dir).toBe('one');
    expect(failures[0].thrown.message).toContain('first cleanup failed');
    expect(failures[1].dir).toBe('three');
    expect(failures[1].cleanup).toEqual({ cleaned: false, reason: 'injected' });
  });
});

describe('entry points and CWD', () => {
  it('runChildVitest закрытый code 0 сообщает cleanup failure', async () => {
    const child = new EventEmitter();
    child.pid = 5151;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    let tempProject;
    try {
      let caught;
      try {
        await runChildVitest('ignored', {
          spawnFn: () => { queueMicrotask(() => child.emit('close', 0, null)); return child; },
          rmSync: () => { throw new Error('injected cleanup failure'); },
          mkdtempSync: (prefix) => { tempProject = fs.mkdtempSync(prefix); return tempProject; },
        });
      } catch (error) { caught = error; }
      expect(caught).toBeInstanceOf(Error);
      expect(caught.childResult).toMatchObject({ closed: true, code: 0 });
      expect(caught.message).toContain('injected cleanup failure');
      expect(caught.message).toContain(path.resolve(tempProject));
    } finally {
      if (tempProject) fs.rmSync(tempProject, { recursive: true, force: true });
    }
  }, VITEST_CHILD_TEST_TIMEOUT_MS);

  it('runChildVitest возвращает non-zero result вместе с cleanup diagnostics', async () => {
    const child = new EventEmitter();
    child.pid = 5152;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    let tempProject;
    try {
      const result = await runChildVitest('ignored', {
        spawnFn: () => {
          queueMicrotask(() => {
            child.stdout.write('non-zero stdout');
            child.stderr.write('non-zero stderr');
            child.emit('close', 1, null);
          });
          return child;
        },
        rmSync: () => { throw new Error('injected nonzero cleanup failure'); },
        mkdtempSync: (prefix) => { tempProject = fs.mkdtempSync(prefix); return tempProject; },
      });
      expect(result.code).toBe(1);
      expect(result.cleanupError.message).toContain('injected nonzero cleanup failure');
      expect(result.tempPath).toBe(path.resolve(tempProject));
      expect(formatChildFailure(result, 'runChildVitest nonzero')).toContain(path.resolve(tempProject));
      expect(formatChildFailure(result, 'runChildVitest nonzero')).toContain('non-zero stdout');
      expect(formatChildFailure(result, 'runChildVitest nonzero')).toContain('non-zero stderr');
    } finally {
      if (tempProject) fs.rmSync(tempProject, { recursive: true, force: true });
    }
  }, VITEST_CHILD_TEST_TIMEOUT_MS);

  it('runChildVitest сохраняет project для unclosed child', async () => {
    const child = new EventEmitter();
    child.pid = 5153;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    let tempProject;
    try {
      const result = await runChildVitest('ignored', {
        spawnFn: () => child,
        killFn: () => new Promise(() => {}),
        timeoutMs: 5,
        teardownTimeoutMs: 10,
        mkdtempSync: (prefix) => { tempProject = fs.mkdtempSync(prefix); return tempProject; },
      });
      expect(result.closed).toBe(false);
      expect(result.tempPath).toBe(path.resolve(tempProject));
      expect(fs.existsSync(tempProject)).toBe(true);
    } finally {
      if (tempProject) fs.rmSync(tempProject, { recursive: true, force: true });
    }
  }, VITEST_CHILD_TEST_TIMEOUT_MS);

  it('runChildVitest success удаляет synthetic project', async () => {
    const child = new EventEmitter();
    child.pid = 5154;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    let tempProject;
    const result = await runChildVitest('ignored', {
      spawnFn: () => { queueMicrotask(() => child.emit('close', 0, null)); return child; },
      mkdtempSync: (prefix) => { tempProject = fs.mkdtempSync(prefix); return tempProject; },
    });
    expect(result.closed).toBe(true);
    expect(result.code).toBe(0);
    expect(fs.existsSync(tempProject)).toBe(false);
    expect(result.cleanupError).toBeUndefined();
    expect(result.tempPath).toBeUndefined();
  }, VITEST_CHILD_TEST_TIMEOUT_MS);

  it('concurrent preparation failure после barrier/roots сохраняет primary и чистит resources', async () => {
    let rootA = null;
    let rootB = null;
    let barrier = null;
    let primaryError = null;
    const resources = [];
    const writeFileSyncFn = () => { throw new Error('preparation failed'); };
    const spawnFn = vi.fn();
    try {
      rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-concurrent-prep-a-'));
      rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-concurrent-prep-b-'));
      barrier = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-concurrent-prep-barrier-'));
      resources.push({ label: 'A', root: rootA }, { label: 'B', root: rootB });
      writeFileSyncFn(path.join(rootA, 'fault'), 'x');
    } catch (error) {
      primaryError = error;
    } finally {
      const finalized = await finalizeConcurrentChildren(resources, barrier);
      expect(finalized.cleanupErrors).toEqual([]);
      expect(finalized.barrierPath).toBeNull();
      expect(fs.existsSync(rootA)).toBe(false);
      expect(fs.existsSync(rootB)).toBe(false);
      expect(fs.existsSync(barrier)).toBe(false);
    }
    expect(primaryError).toEqual(expect.objectContaining({ message: 'preparation failed' }));
    expect(spawnFn).not.toHaveBeenCalled();
    expect(formatConcurrentFailure(resources, primaryError, [], null)).toContain('preparation failed');
  }, VITEST_CHILD_TEST_TIMEOUT_MS);

  it('concurrent spawn(A) failure не создаёт supervisors и чистит roots/barrier', async () => {
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-concurrent-spawn-a-'));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-concurrent-spawn-b-'));
    const barrier = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-concurrent-spawn-barrier-'));
    const resources = [{ label: 'A', root: rootA }, { label: 'B', root: rootB }];
    const spawnError = new Error('spawn A failed');
    let primaryError = null;
    let finalized;
    try {
      startConcurrentChildren(resources, () => { throw spawnError; }, vi.fn());
    } catch (error) {
      primaryError = error;
    } finally {
      finalized = await finalizeConcurrentChildren(resources, barrier);
    }
    try {
      expect(primaryError).toBe(spawnError);
      expect(resources[0].supervisor).toBeUndefined();
      expect(resources[1].supervisor).toBeUndefined();
      expect(finalized.cleanupErrors).toEqual([]);
      expect(fs.existsSync(rootA)).toBe(false);
      expect(fs.existsSync(rootB)).toBe(false);
      expect(fs.existsSync(barrier)).toBe(false);
      expect(formatConcurrentFailure(resources, primaryError, finalized.cleanupErrors, finalized.barrierPath)).toContain('spawn A failed');
    } finally {
      for (const dir of [rootA, rootB, barrier]) if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    }
  }, VITEST_CHILD_TEST_TIMEOUT_MS);

  it('concurrent spawn(B) failure происходит после supervision A', async () => {
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-concurrent-order-a-'));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-concurrent-order-b-'));
    const barrier = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-concurrent-order-barrier-'));
    const events = [];
    const resources = [{ label: 'A', root: rootA }, { label: 'B', root: rootB }];
    const spawnError = new Error('spawn B failed');
    let primaryError = null;
    let finalized;
    try {
      startConcurrentChildren(resources, (resource) => {
        events.push(`spawn:${resource.label}`);
        if (resource.label === 'B') throw spawnError;
        return { pid: 6161 };
      }, (child, resource) => {
        events.push(`supervise:${resource.label}`);
        return Promise.resolve({ pid: child.pid, code: 0, closed: true });
      });
    } catch (error) {
      primaryError = error;
    } finally {
      finalized = await finalizeConcurrentChildren(resources, barrier);
    }
    try {
      expect(primaryError).toBe(spawnError);
      expect(events).toEqual(['spawn:A', 'supervise:A', 'spawn:B']);
      expect(resources[0].supervisor).toBeTruthy();
      expect(resources[1].supervisor).toBeUndefined();
      expect(finalized.preservedPaths).toEqual([]);
      expect(fs.existsSync(rootA)).toBe(false);
      expect(fs.existsSync(rootB)).toBe(false);
      expect(fs.existsSync(barrier)).toBe(false);
      expect(formatConcurrentFailure(resources, primaryError, finalized.cleanupErrors, finalized.barrierPath)).toContain('spawn B failed');
    } finally {
      for (const dir of [rootA, rootB, barrier]) if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    }
  }, VITEST_CHILD_TEST_TIMEOUT_MS);

  it('concurrent closed non-zero child удаляет root, но остаётся failure', async () => {
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-concurrent-nonzero-a-'));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-concurrent-nonzero-b-'));
    const barrier = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-concurrent-nonzero-barrier-'));
    const resources = [{ label: 'A', root: rootA }, { label: 'B', root: rootB }];
    const events = [];
    try {
      startConcurrentChildren(resources, (resource) => {
        events.push(`spawn:${resource.label}`);
        return { pid: resource.label === 'A' ? 6162 : 6163 };
      }, (child, resource) => {
        events.push(`supervise:${resource.label}`);
        return Promise.resolve(resource.label === 'A'
          ? { pid: child.pid, code: 1, closed: true, stdout: 'out', stderr: 'err' }
          : { pid: child.pid, code: 0, closed: true, stdout: '', stderr: '' });
      });
      expect(events).toEqual(['spawn:A', 'supervise:A', 'spawn:B', 'supervise:B']);
      const finalized = await finalizeConcurrentChildren(resources, barrier);
      expect(finalized.cleanupErrors).toEqual([]);
      expect(fs.existsSync(rootA)).toBe(false);
      expect(fs.existsSync(rootB)).toBe(false);
      expect(fs.existsSync(barrier)).toBe(false);
      const message = formatConcurrentFailure(resources, null, finalized.cleanupErrors, finalized.barrierPath);
      const failure = new AggregateError([new Error(formatChildFailure(resources[0].result, 'concurrent child A'))], message);
      expect(failure).toBeInstanceOf(AggregateError);
      expect(failure.message).toContain('status=1');
      expect(failure.message).toContain('out');
      expect(failure.message).toContain('err');
    } finally {
      for (const dir of [rootA, rootB, barrier]) if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    }
  }, VITEST_CHILD_TEST_TIMEOUT_MS);

  it('concurrent cleanup сохраняет root unclosed child и barrier, но удаляет closed peer', async () => {
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-concurrent-closed-'));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-concurrent-unclosed-'));
    const barrier = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-concurrent-barrier-'));
    const resources = [{ label: 'A', root: rootA }, { label: 'B', root: rootB }];
    const events = [];
    try {
      startConcurrentChildren(resources, (resource) => {
        events.push(`spawn:${resource.label}`);
        return { pid: resource.label === 'A' ? 1 : 2 };
      }, (child, resource) => {
        events.push(`supervise:${resource.label}`);
        return Promise.resolve(resource.label === 'A'
          ? { pid: child.pid, code: 0, closed: true, stdout: '', stderr: '' }
          : { pid: child.pid, code: null, closed: false, timedOut: true, state: 'timed_out_unclosed', killError: new Error('B kill failed'), stdout: '', stderr: '' });
      });
      expect(events).toEqual(['spawn:A', 'supervise:A', 'spawn:B', 'supervise:B']);
      const finalized = await finalizeConcurrentChildren(resources, barrier);
      expect(fs.existsSync(rootA)).toBe(false);
      expect(fs.existsSync(rootB)).toBe(true);
      expect(resources[1].result.tempPath).toBe(path.resolve(rootB));
      expect(finalized.barrierPath).toBe(path.resolve(barrier));
      expect(finalized.preservedPaths).toEqual([path.resolve(rootB), path.resolve(barrier)]);
      const message = formatConcurrentFailure(resources, null, finalized.cleanupErrors, finalized.barrierPath, finalized.preservedPaths);
      expect(message).toContain(path.resolve(rootB));
      expect(message).toContain(path.resolve(barrier));
      expect(message).toContain('pid=2');
      expect(message).toContain('B kill failed');
    } finally {
      for (const dir of [rootA, rootB, barrier]) if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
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
    const resources = [{ label: 'A', root: rootA }, { label: 'B', root: rootB }];
    const events = [];
    try {
      startConcurrentChildren(resources, (resource) => {
        events.push(`spawn:${resource.label}`);
        return { pid: resource.label === 'A' ? 1 : 2 };
      }, (child, resource) => {
        events.push(`supervise:${resource.label}`);
        return Promise.resolve({ pid: child.pid, code: 0, closed: true, stdout: '', stderr: '' });
      });
      expect(events).toEqual(['spawn:A', 'supervise:A', 'spawn:B', 'supervise:B']);
      const finalized = await finalizeConcurrentChildren(resources, barrier, { rmSync: failingRm });
      expect(finalized.cleanupErrors).toHaveLength(1);
      expect(finalized.cleanupErrors[0].path).toBe(path.resolve(rootA));
      expect(fs.existsSync(rootB)).toBe(false);
      expect(fs.existsSync(barrier)).toBe(false);
    } finally {
      fs.rmSync(rootA, { recursive: true, force: true });
    }
  }, VITEST_CHILD_TEST_TIMEOUT_MS);

  it('concurrent barrier delete failure сохраняет только barrier diagnostics', async () => {
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-concurrent-barrier-fail-a-'));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-concurrent-barrier-fail-b-'));
    const barrier = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-concurrent-barrier-fail-'));
    const resources = [{ label: 'A', root: rootA }, { label: 'B', root: rootB }];
    const barrierError = new Error('barrier cleanup failed');
    const events = [];
    try {
      startConcurrentChildren(resources, (resource) => {
        events.push(`spawn:${resource.label}`);
        return { pid: resource.label === 'A' ? 21 : 22 };
      }, (child, resource) => {
        events.push(`supervise:${resource.label}`);
        return Promise.resolve({ pid: child.pid, code: 0, closed: true, stdout: '', stderr: '' });
      });
      expect(events).toEqual(['spawn:A', 'supervise:A', 'spawn:B', 'supervise:B']);
      const finalized = await finalizeConcurrentChildren(resources, barrier, {
        rmSync: (target, options) => {
          if (path.resolve(target) === path.resolve(barrier)) throw barrierError;
          fs.rmSync(target, options);
        },
      });
      expect(finalized.cleanupErrors).toEqual([expect.objectContaining({ label: 'barrier', error: barrierError, path: path.resolve(barrier) })]);
      expect(finalized.preservedPaths).toContain(path.resolve(barrier));
      expect(finalized.barrierPath).toBe(path.resolve(barrier));
      expect(fs.existsSync(rootA)).toBe(false);
      expect(fs.existsSync(rootB)).toBe(false);
      expect(fs.existsSync(barrier)).toBe(true);
    } finally {
      for (const dir of [rootA, rootB, barrier]) if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    }
  }, VITEST_CHILD_TEST_TIMEOUT_MS);

  it('concurrent cleanup продолжает roots после silent delete и сохраняет diagnostics', async () => {
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-concurrent-silent-a-'));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-concurrent-silent-b-'));
    const barrier = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-concurrent-silent-barrier-'));
    const resources = [{ label: 'A', root: rootA }, { label: 'B', root: rootB }];
    const events = [];
    try {
      startConcurrentChildren(resources, (resource) => {
        events.push(`spawn:${resource.label}`);
        return { pid: resource.label === 'A' ? 1 : 2 };
      }, (child, resource) => {
        events.push(`supervise:${resource.label}`);
        return Promise.resolve({ pid: child.pid, code: 0, closed: true, stdout: '', stderr: '' });
      });
      expect(events).toEqual(['spawn:A', 'supervise:A', 'spawn:B', 'supervise:B']);
      const finalized = await finalizeConcurrentChildren(resources, barrier, { rmSync: (target, options) => { if (path.resolve(target) !== path.resolve(rootA)) fs.rmSync(target, options); } });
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
      let caught;
      try {
        await runChildVitest('ignored', {
          mkdtempSync: () => tempProject,
          writeFileSync: () => { throw new Error('preparation failed'); },
          rmSync: () => { throw new Error('cleanup failed'); },
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(AggregateError);
      expect(caught.message).toContain('preparation failed');
      expect(caught.message).toContain('cleanup failed');
      expect(caught.message).toContain(path.resolve(tempProject));
      expect(caught.errors).toHaveLength(2);
      expect(caught.errors[0].message).toContain('preparation failed');
      expect(caught.errors[1].message).toContain('cleanup failed');
      expect(caught.childResult).toBeUndefined();
    } finally {
      fs.rmSync(tempProject, { recursive: true, force: true });
    }
  }, VITEST_CHILD_TEST_TIMEOUT_MS);

  it('параллельные процессы используют разные SQLite paths (concurrent spawn)', async () => {
    const dataDirAbs2 = path.resolve('src/core/data-dir.js').replace(/\\/g, '\\\\');
    let readyBarrier = null;
    let resources = [];
    let primaryError;
    let finalized = { cleanupErrors: [], preservedPaths: [], barrierPath: null };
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
      const codeA = codeTemplate('A');
      const codeB = codeTemplate('B');
      const tmpRootA = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-par-a-'));
      const tmpRootB = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-par-b-'));
      resources = [
        { label: 'A', root: tmpRootA },
        { label: 'B', root: tmpRootB },
      ];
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
      resources[0].args = [vitestBin, 'run', fileA, '--config', configA];
      resources[1].args = [vitestBin, 'run', fileB, '--config', configB];
      startConcurrentChildren(resources,
        (resource) => spawn(process.execPath, resource.args, { env, stdio: 'pipe', cwd: resource.root }),
        (child) => waitForChild(child, { timeoutMs: VITEST_CHILD_TIMEOUT_MS, teardownTimeoutMs: TEARDOWN_TIMEOUT_MS }));
      await Promise.all(resources.map(async (resource) => { resource.result = await resource.supervisor; }));
    } catch (error) {
      primaryError = error;
    } finally {
      finalized = await finalizeConcurrentChildren(resources, readyBarrier);
    }
    const lifecycleFailed = resources.some(({ result }) => !result || result.closed !== true || result.killError || result.cleanupError || result.code !== 0);
    if (primaryError || lifecycleFailed || finalized.cleanupErrors.length || finalized.preservedPaths.length || finalized.barrierPath) {
      const childFailures = resources.filter(({ result }) => !result || result.closed !== true || result.code !== 0 || result.killError)
        .map(({ label, result }) => new Error(formatChildFailure(result, `concurrent child ${label}`)));
      const causes = [...new Set([primaryError, ...childFailures,
        ...resources.flatMap(({ result }) => [result?.spawnError, result?.killError]),
        ...finalized.cleanupErrors.map(({ error }) => error)].filter(Boolean))];
      throw new AggregateError(causes, formatConcurrentFailure(resources, primaryError,
        finalized.cleanupErrors, finalized.barrierPath, finalized.preservedPaths));
    }
    const [resultA, resultB] = resources.map(({ result }) => result);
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
    let externalCwd = null;
    let result = null;
    let primaryError = null;
    let lifecycle = null;
    try {
    externalCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-cwd-test-'));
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
    if (result.closed !== true || result.code !== 0 || result.spawnError || result.killError) {
      throw new Error(formatChildFailure(result, 'external cwd Vitest'));
    }
    expect(result.status, formatChildFailure(result, 'external cwd Vitest')).toBe(0);
    expect(result.stdout).toContain('CWD:' + externalCwd);
    } catch (error) {
      primaryError = error;
    } finally {
      lifecycle = finalizeChildLifecycle({ context: 'External CWD lifecycle', result, primaryError,
        paths: [{ label: 'externalCwd', path: externalCwd }] });
    }
    if (lifecycle.error) throw lifecycle.error;
  }, VITEST_CHILD_TEST_TIMEOUT_MS);
});
