const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const { logger } = require('../logger');
const { createTables, migrateTables } = require('./schema');
const {
  createProfileQueries,
  createProxyQueries,
  createCookieQueries,
  createLogQueries,
  createSystemConfigQueries,
  createProjectQueries,
  createMatrixQueries,
  createRunQueries,
  createRunTaskQueries,
  createScheduleQueries,
  createScheduledRunQueries,
} = require('./queries');
const { getDataDir } = require('../core/data-dir');
const os = require('os');

let db = null;

function isTestRuntime() {
  return !!process.env.VITEST || process.env.MULTIMANAGER_TEST_ISOLATION === '1';
}

// Fallback-логика должна совпадать с src/core/data-dir.js#getDataDir().
// При изменении fallback в data-dir.js обновить и здесь, иначе fail-safe рассинхронизируется.
function getFallbackDataDir() {
  const platform = process.platform;
  const home = process.env.HOME || process.env.USERPROFILE || '';
  if (platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'MultiManager');
  }
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'MultiManager');
  }
  return path.join(home, '.config', 'MultiManager');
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

function getDbPath() {
  return path.join(getDataDir(), 'app.db');
}

function initDatabase() {
  if (db) return db;

  const dbPath = getDbPath();
  assertSafeTestDataDir(dbPath);
  const dir = path.dirname(dbPath);
  
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  db = new Database(dbPath);
  
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  createTables(db);
  migrateTables(db);

  logger.info(`База данных инициализирована: ${dbPath}`);
  
  return db;
}

function getDatabase() {
  if (!db) {
    throw new Error('База данных не инициализирована. Вызовите initDatabase()');
  }
  return db;
}

function closeDatabase() {
  if (db) {
    db.close();
    db = null;
    logger.info('База данных закрыта');
  }
}

module.exports = { 
  initDatabase, 
  getDatabase, 
  closeDatabase, 
  getDbPath,
  createProfileQueries,
  createProxyQueries,
  createCookieQueries,
  createLogQueries,
  createSystemConfigQueries,
  createProjectQueries,
  createMatrixQueries,
  createRunQueries,
  createRunTaskQueries,
  createScheduleQueries,
  createScheduledRunQueries,
};
