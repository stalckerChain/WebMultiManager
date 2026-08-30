const fs = require('fs');
const path = require('path');
const os = require('os');

const TEST_DATA_DIR_PREFIX = 'mm-test-';
const ENV_KEY = 'MULTIMANAGER_DATA_DIR';
const MARKER_KEY = 'MULTIMANAGER_TEST_ISOLATION';
const GLOBAL_KEY = Symbol.for('__mm_test_data_dir_state__');
const OWNED_KEY = Symbol.for('__mm_owned_test_data_dirs__');

function getWorkerId() {
  return process.env.VITEST_WORKER_ID || process.env.VITEST_POOL_ID || 'main';
}

function getGlobalState() {
  return globalThis[GLOBAL_KEY] || null;
}

function setGlobalState(state) {
  globalThis[GLOBAL_KEY] = state;
}

function clearGlobalState() {
  delete globalThis[GLOBAL_KEY];
}

function getOwnedDirs() {
  if (!globalThis[OWNED_KEY]) globalThis[OWNED_KEY] = new Set();
  return globalThis[OWNED_KEY];
}

function isSafeTestDir(dir) {
  if (!dir || typeof dir !== 'string') return false;
  let resolved;
  try {
    resolved = path.resolve(dir);
  } catch {
    return false;
  }
  if (!path.isAbsolute(resolved)) return false;
  const tmp = path.resolve(os.tmpdir());
  const rel = path.relative(tmp, resolved);
  if (!rel) return false;
  if (rel.startsWith('..' + path.sep) || rel === '..' || path.isAbsolute(rel)) return false;
  if (!resolved.startsWith(tmp + path.sep) && resolved !== tmp) {
    const normalizedTmp = tmp.endsWith(path.sep) ? tmp : tmp + path.sep;
    if (!resolved.startsWith(normalizedTmp)) return false;
  }
  const base = path.basename(resolved);
  if (!base.startsWith(TEST_DATA_DIR_PREFIX)) return false;
  return true;
}

function ensureTestDataDir() {
  const workerId = getWorkerId();
  const pid = process.pid;
  const state = getGlobalState();

  // Reuse only if owned by current process/worker and env still points to it
  if (
    state &&
    state.dir &&
    state.pid === pid &&
    state.workerId === workerId &&
    process.env[ENV_KEY] === state.dir &&
    isSafeTestDir(state.dir)
  ) {
    try {
      if (fs.existsSync(state.dir)) {
        if (!process.env[MARKER_KEY]) process.env[MARKER_KEY] = '1';
        return state.dir;
      }
    } catch {}
  }

  // Do NOT reuse inherited env without valid ownership – create new
  // Inherited safe dir (e.g., from parent process) is treated as external and left untouched.

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), TEST_DATA_DIR_PREFIX));
  const canonical = path.resolve(tmp);
  getOwnedDirs().add(canonical);

  // Save original env only once per worker/process lifecycle
  let savedEnv;
  let savedMarker;
  let hasSaved = false;
  if (state && state.hasSaved) {
    savedEnv = state.savedEnv;
    savedMarker = state.savedMarker;
    hasSaved = true;
  } else {
    savedEnv = process.env[ENV_KEY];
    savedMarker = process.env[MARKER_KEY];
    hasSaved = true;
  }

  process.env[ENV_KEY] = canonical;
  process.env[MARKER_KEY] = '1';

  setGlobalState({
    dir: canonical,
    pid,
    workerId,
    savedEnv,
    savedMarker,
    hasSaved,
  });

  return canonical;
}

function createTestDataDir() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), TEST_DATA_DIR_PREFIX));
  const canonical = path.resolve(tmp);
  getOwnedDirs().add(canonical);
  return canonical;
}

function getTestDataDir() {
  const state = getGlobalState();
  if (state && state.dir) return path.resolve(state.dir);
  return null;
}

function restoreEnv() {
  const state = getGlobalState();
  if (!state || !state.hasSaved) return;
  if (state.savedEnv === undefined) {
    delete process.env[ENV_KEY];
  } else {
    process.env[ENV_KEY] = state.savedEnv;
  }
  if (state.savedMarker === undefined) {
    delete process.env[MARKER_KEY];
  } else {
    process.env[MARKER_KEY] = state.savedMarker;
  }
  clearGlobalState();
}

function cleanupTestDataDir(targetDir) {
  let dir = null;
  if (targetDir) {
    dir = path.resolve(targetDir);
  } else {
    const state = getGlobalState();
    if (state && state.dir) dir = path.resolve(state.dir);
  }
  if (!dir) return { cleaned: false, reason: 'no dir' };

  if (!isSafeTestDir(dir)) {
    console.error(`[test-data-dir] refusing to delete unsafe path: ${dir}`);
    return { cleaned: false, reason: 'unsafe' };
  }

  if (!fs.existsSync(dir)) {
    return { cleaned: false, reason: 'no dir' };
  }

  // A path inherited through the environment is never proof of ownership.
  // The registry is process-local and is populated only when this process
  // creates the directory.
  if (!getOwnedDirs().has(dir)) {
    return { cleaned: false, reason: 'not owned' };
  }

  try {
    let dbMod = null;
    try {
      dbMod = require('../../src/db');
    } catch {}
    if (!dbMod) {
      try {
        dbMod = require('../../src/db/index.js');
      } catch {}
    }
    if (dbMod && typeof dbMod.closeDatabase === 'function') {
      try {
        dbMod.closeDatabase();
      } catch (e) {
        console.error(`[test-data-dir] closeDatabase failed: ${e.message}`);
      }
    }
  } catch (e) {
    // ignore
  }

  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    console.error(`[test-data-dir] cleanup failed for ${dir}: ${e.message}`);
    return { cleaned: false, error: e };
  }

  const state = getGlobalState();
  if (state && state.dir === dir) {
    clearGlobalState();
  }
  getOwnedDirs().delete(dir);

  return { cleaned: true };
}

function cleanupInstalledDir() {
  return cleanupTestDataDir(null);
}

module.exports = {
  TEST_DATA_DIR_PREFIX,
  ENV_KEY,
  MARKER_KEY,
  GLOBAL_KEY,
  isSafeTestDir,
  ensureTestDataDir,
  createTestDataDir,
  getTestDataDir,
  restoreEnv,
  cleanupTestDataDir,
  cleanupInstalledDir,
  installTestDataDir: ensureTestDataDir,
  getInstalledDir: getTestDataDir,
};
