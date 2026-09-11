/**
 * Application entry point.
 */

'use strict';

const http = require('http');
const { app, setupWebSocket } = require('./core/app');
const { logger, cleanupRunLogs } = require('./logger');
const { initDatabase, getDatabase } = require('./db');
const { createSystemConfigQueries } = require('./db/queries');
const { setToken, notifyToken, resolveToken } = require('./api/auth');
const { performBackup } = require('./backup');
const { getBrowserRuntime, getRuntime } = require('./runtime');
const crypto = require('crypto');

const args = process.argv.slice(2);
const tokenArg = args.find(arg => arg.startsWith('--api-token='));
const portArg = args.find(arg => arg.startsWith('--port='));
const explicitToken = tokenArg ? tokenArg.split('=')[1] : (process.env.API_TOKEN || null);
const port = portArg ? parseInt(portArg.split('=')[1], 10) : (process.env.PORT || 3000);

let schedulerStarted = false;
try {
  initDatabase();
} catch (err) {
  logger.error({ err: err.message }, 'Failed to initialize database — application cannot start');
  process.exit(1);
}

const db = getDatabase();
const systemConfigQueries = createSystemConfigQueries(db);

// Token resolution
const { token } = resolveToken({
  explicitToken,
  configQueries: systemConfigQueries,
  generate: () => crypto.randomBytes(32).toString('hex'),
});

setToken(token);
notifyToken(token);

// Sync operations before async
const staleProfiles = db.prepare("SELECT id FROM profiles WHERE status IN ('running', 'starting')").all();
if (staleProfiles.length > 0) {
  db.prepare("UPDATE profiles SET status = 'stopped', pid = NULL WHERE status IN ('running', 'starting')").run();
  logger.info(`Сброшены ${staleProfiles.length} профилей со старыми статусами`);
}

// Global Profile Queue: reset stale run_tasks
try {
  const { resetStaleTasks } = require('./executor');
  resetStaleTasks(db);
} catch (err) {
  logger.warn({ err: err.message }, 'Failed to reset stale run_tasks');
}

// Async backup
performBackup(db).catch(err => logger.warn(`Hot backup пропущен (некритично): ${err.message}`));

// Run logs cleanup
try {
  const result = cleanupRunLogs({ activeRunId: null });
  if (result.removed > 0) {
    logger.info(`Очищены устаревшие run-логи: ${result.removed} каталогов, освобождено ${result.freedBytes} байт`);
  }
} catch (err) {
  logger.warn(`Очистка run-логов при старте не удалась: ${err.message}`);
}

// Runtime reconcile on startup
try {
  const runtime = getRuntime();
  const registry = runtime.getRegistry();
  if (registry.getManagedCount() > 0) {
    logger.warn('Runtime registry not empty on startup — unexpected state');
  }
} catch (err) {
  logger.warn({ err: err.message }, 'Runtime check failed');
}

// Scheduler initialization
try {
  const scheduler = require('./scheduler');
  scheduler.start().then(() => { schedulerStarted = true; }).catch(err => {
    logger.error({ err: err.message }, 'Scheduler failed to start — automation disabled until restart');
  });
} catch (err) {
  logger.error({ err: err.message }, 'Scheduler initialization error');
}

const server = http.createServer(app);
setupWebSocket(server);

server.listen(port, '127.0.0.1', () => {
  logger.info(`Core-движок запущен на http://127.0.0.1:${port}`);
  logger.info(`WebSocket доступен на ws://127.0.0.1:${port}/ws`);
});

/**
 * Coordinated shutdown: runtime cleanup → scheduler → server → exit.
 */
let isShuttingDown = false;
async function shutdown(signal) {
  if (isShuttingDown) {
    logger.warn(`Repeated ${signal} — forcing immediate exit`);
    process.exit(1);
  }
  isShuttingDown = true;

  logger.info(`${signal} received — starting coordinated shutdown`);

  // 1. Stop scheduler
  try { require('./scheduler').stop(); } catch (_e) { /* ignore */ }

  // 2. Runtime coordinated shutdown
  try {
    const runtime = getRuntime();
    await runtime.coordinatedShutdown();
  } catch (err) {
    logger.error({ err: err.message }, 'Runtime shutdown failed');
  }

  // 3. Close HTTP server
  try { server.close(); } catch (_e) { /* ignore */ }

  // 4. Close DB
  try {
    const { closeDatabase } = require('./db');
    closeDatabase();
  } catch (_e) { /* ignore */ }

  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
