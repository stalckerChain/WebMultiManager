const path = require('path');
const os = require('os');
const { getFallbackDataDir } = require('../core/data-dir');

function isTestRuntime() {
  return !!process.env.VITEST || process.env.MULTIMANAGER_TEST_ISOLATION === '1';
}

function assertSafeTestDataDir(dbPath) {
  if (!isTestRuntime()) return;
  const override = process.env.MULTIMANAGER_DATA_DIR;
  if (override === undefined || override === '' || typeof override !== 'string' || !path.isAbsolute(override)) {
    throw new Error(
      `Test runtime requires absolute MULTIMANAGER_DATA_DIR. Received: "${override}". ` +
      `Ensure Vitest setupFiles includes tests/setup/test-data-isolation.setup.js`
    );
  }
  const fallbackDir = path.resolve(getFallbackDataDir());
  const fallbackDb = path.join(fallbackDir, 'app.db');
  const resolvedDb = path.resolve(dbPath);
  const isSamePath = process.platform === 'win32'
    ? resolvedDb.toLowerCase() === fallbackDb.toLowerCase()
    : resolvedDb === fallbackDb;
  if (isSamePath) {
    throw new Error(
      `Test data dir resolves to production fallback "${fallbackDb}". ` +
      `This would overwrite user data. Set MULTIMANAGER_DATA_DIR to a unique temp directory (os.tmpdir()/mm-test-...).`
    );
  }
  // Ensure DB path is inside system temp to prevent accidental production data access.
  const tmp = path.resolve(os.tmpdir());
  const rel = path.relative(tmp, resolvedDb);
  const outsideTmp = !rel || rel.startsWith('..' + path.sep) || rel === '..' || path.isAbsolute(rel);
  if (outsideTmp) {
    const resolvedOverride = path.resolve(override);
    throw new Error(
      `Test MULTIMANAGER_DATA_DIR "${resolvedOverride}" must be inside system temp "${tmp}" to avoid production data. ` +
      `Use fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-'))`
    );
  }
}

module.exports = { isTestRuntime, getFallbackDataDir, assertSafeTestDataDir };
