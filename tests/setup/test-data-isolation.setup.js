import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { ensureTestDataDir, cleanupInstalledDir, TEST_DATA_DIR_PREFIX } = require('../helpers/test-data-dir');

// Early isolation: ensure unique temp data dir before any app module is imported
const dir = ensureTestDataDir();

// Register cleanup on Vitest lifecycle.
// Vitest 3 workers: each worker/process should clean up its own dir.
// We use both afterAll (per file) and process exit handlers.
// Cleanup is idempotent and guarded to only delete dirs inside os.tmpdir() with expected prefix.

let cleaned = false;

function doCleanup() {
  if (cleaned) return;
  // Best-effort close DB handled inside helper
  try {
    const res = cleanupInstalledDir();
    if (res && res.cleaned) cleaned = true;
  } catch (e) {
    // Visible diagnostics, but don't mask test errors
    console.error(`[test-data-isolation] cleanup error: ${e && e.message}`);
  }
}

// Vitest provides global afterAll in setupFiles context
if (typeof afterAll === 'function') {
  afterAll(async () => {
    // Attempt to close DB before potential delete; deletion deferred to process exit
    // to avoid deleting while next file in same worker still needs the dir.
    // We only do per-file DB close, not dir delete.
    try {
      const dbMod = require('../../src/db');
      if (dbMod && typeof dbMod.closeDatabase === 'function') {
        try { dbMod.closeDatabase(); } catch {}
      }
    } catch {}
  });
}

// Process-level cleanup for worker exit
process.once('exit', doCleanup);
process.once('SIGINT', () => { doCleanup(); });
process.once('SIGTERM', () => { doCleanup(); });

// Also handle beforeExit for workers that stay alive
process.once('beforeExit', doCleanup);

module.exports = { dir, TEST_DATA_DIR_PREFIX };
