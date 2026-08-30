const fs = require('fs');
const path = require('path');
const os = require('os');

const TEST_DATA_DIR_PREFIX = 'mm-test-';
const ENV_KEY = 'MULTIMANAGER_DATA_DIR';
const MARKER_KEY = 'MULTIMANAGER_TEST_ISOLATION';

let installedDir = null;
let savedEnv = undefined;
let savedMarker = undefined;
let hasSaved = false;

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
  // rel == '' means dir == tmp itself -> not safe (needs prefix)
  if (!rel) return false;
  // outside tmp or absolute
  if (rel.startsWith('..' + path.sep) || rel === '..' || path.isAbsolute(rel)) return false;
  // also handle Windows drive mismatch where relative returns absolute path
  if (!resolved.startsWith(tmp + path.sep) && resolved !== tmp) {
    // fallback check via startsWith for safety
    // if relative is absolute, already rejected; otherwise check prefix
    // ensure resolved is inside tmp
    const normalizedTmp = tmp.endsWith(path.sep) ? tmp : tmp + path.sep;
    if (!resolved.startsWith(normalizedTmp)) return false;
  }
  const base = path.basename(resolved);
  if (!base.startsWith(TEST_DATA_DIR_PREFIX)) return false;
  return true;
}

function ensureTestDataDir() {
  // If already installed and env still points to it, reuse
  if (installedDir && process.env[ENV_KEY] === installedDir && fs.existsSync(installedDir)) {
    return installedDir;
  }
  // If env already points to a safe existing temp dir (e.g., reused from previous file in same worker), reuse it
  const existing = process.env[ENV_KEY];
  if (existing && isSafeTestDir(existing)) {
    try {
      if (fs.existsSync(path.resolve(existing))) {
        installedDir = path.resolve(existing);
        // ensure marker
        if (!process.env[MARKER_KEY]) process.env[MARKER_KEY] = '1';
        return installedDir;
      }
    } catch {}
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), TEST_DATA_DIR_PREFIX));
  const canonical = path.resolve(tmp);

  if (!hasSaved) {
    savedEnv = process.env[ENV_KEY];
    savedMarker = process.env[MARKER_KEY];
    hasSaved = true;
  }

  process.env[ENV_KEY] = canonical;
  process.env[MARKER_KEY] = '1';

  installedDir = canonical;
  return canonical;
}

function createTestDataDir() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), TEST_DATA_DIR_PREFIX));
  const canonical = path.resolve(tmp);
  return canonical;
}

function getTestDataDir() {
  return installedDir ? path.resolve(installedDir) : null;
}

function restoreEnv() {
  if (!hasSaved) return;
  if (savedEnv === undefined) {
    delete process.env[ENV_KEY];
  } else {
    process.env[ENV_KEY] = savedEnv;
  }
  if (savedMarker === undefined) {
    delete process.env[MARKER_KEY];
  } else {
    process.env[MARKER_KEY] = savedMarker;
  }
  installedDir = null;
  hasSaved = false;
}

function cleanupTestDataDir(targetDir) {
  const dir = targetDir ? path.resolve(targetDir) : installedDir ? path.resolve(installedDir) : null;
  if (!dir) return { cleaned: false, reason: 'no dir' };

  if (!isSafeTestDir(dir)) {
    console.error(`[test-data-dir] refusing to delete unsafe path: ${dir}`);
    return { cleaned: false, reason: 'unsafe' };
  }

  // Try to close singleton DB before deleting (best-effort)
  try {
    // Use require to avoid ESM issues; try both paths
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
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch (e) {
    console.error(`[test-data-dir] cleanup failed for ${dir}: ${e.message}`);
    return { cleaned: false, error: e };
  }

  // If this was the installedDir, clear state
  if (installedDir && path.resolve(installedDir) === dir) {
    installedDir = null;
  }

  return { cleaned: true };
}

function cleanupInstalledDir() {
  return cleanupTestDataDir(installedDir);
}

module.exports = {
  TEST_DATA_DIR_PREFIX,
  ENV_KEY,
  MARKER_KEY,
  isSafeTestDir,
  ensureTestDataDir,
  createTestDataDir,
  getTestDataDir,
  restoreEnv,
  cleanupTestDataDir,
  cleanupInstalledDir,
  // aliases for convenience
  installTestDataDir: ensureTestDataDir,
  getInstalledDir: getTestDataDir,
};
