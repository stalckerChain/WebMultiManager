import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { ensureTestDataDir, cleanupInstalledDir, TEST_DATA_DIR_PREFIX } = require('../helpers/test-data-dir');

const LIFECYCLE_KEY = Symbol.for('__mm_test_lifecycle__');

function getWorkerId() {
  return process.env.VITEST_WORKER_ID || process.env.VITEST_POOL_ID || 'main';
}

// Early isolation: ensure unique temp data dir before any app module is imported
// Helper's ensureTestDataDir handles ownership via global Symbol and PID+workerId
const dir = ensureTestDataDir();

function doCleanup() {
  try {
    const res = cleanupInstalledDir();
    // diagnostics visible but don't mask test errors
    if (res && res.error) console.error(`[test-data-isolation] cleanup error: ${res.error.message}`);
  } catch (e) {
    console.error(`[test-data-isolation] cleanup error: ${e && e.message}`);
  }
}

// Register process lifecycle handlers exactly once per worker/process
if (!globalThis[LIFECYCLE_KEY]) {
  globalThis[LIFECYCLE_KEY] = { registered: true, pid: process.pid, workerId: getWorkerId(), dir };
  process.once('exit', doCleanup);
  process.once('beforeExit', doCleanup);
  // SIGINT/SIGTERM cleanup without breaking Vitest's own handlers or hanging on Ctrl+C
  process.once('SIGINT', doCleanup);
  process.once('SIGTERM', doCleanup);
}

// Vitest provides global afterAll in setupFiles context – per-file DB close, not dir delete
if (typeof afterAll === 'function') {
  afterAll(async () => {
    try {
      const dbMod = require('../../src/db');
      if (dbMod && typeof dbMod.closeDatabase === 'function') {
        try { dbMod.closeDatabase(); } catch {}
      }
    } catch {}
  });
}

export { dir, TEST_DATA_DIR_PREFIX };
