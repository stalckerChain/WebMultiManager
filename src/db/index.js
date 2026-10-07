const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const { getDataDir } = require('../core/data-dir');
const { assertSafeTestDataDir } = require('./test-data-guard');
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
const { createBrowserLifecycleQueries } = require('./browser-instances');
const { createAutomationV1Queries } = require('./automation-v1');
const { createSchedulerV1Queries } = require('../scheduler/scheduler-v1');

let db = null;

// Lazily require logger after guard to avoid filesystem side effects (logs dir creation) before fail-safe.
function getLogger() {
  return require('../logger').logger;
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

  getLogger().info(`База данных инициализирована: ${dbPath}`);
  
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
    try { getLogger().info('База данных закрыта'); } catch (_e) { /* ignore logger failure */ }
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
  createBrowserLifecycleQueries,
  createAutomationV1Queries,
  createSchedulerV1Queries,
};
