const path = require('path');
const { getFallbackDataDir, assertSafeTestDataDir: assertDataDir } = require('../core/data-dir');

function isTestRuntime() {
  return !!process.env.VITEST || process.env.MULTIMANAGER_TEST_ISOLATION === '1';
}

function assertSafeTestDataDir(dbPath) {
  if (!isTestRuntime()) return;
  assertDataDir(process.env.MULTIMANAGER_DATA_DIR);
  if (dbPath === undefined) return;
  const resolvedDb = path.resolve(dbPath);
  const expectedDb = path.join(path.resolve(process.env.MULTIMANAGER_DATA_DIR), 'app.db');
  if (process.platform === 'win32' ? resolvedDb.toLowerCase() !== expectedDb.toLowerCase() : resolvedDb !== expectedDb) {
    throw new Error(`Database path must be inside test data dir "${process.env.MULTIMANAGER_DATA_DIR}"`);
  }
}

module.exports = { isTestRuntime, getFallbackDataDir, assertSafeTestDataDir };
