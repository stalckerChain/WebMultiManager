/**
 * Application entry point.
 */

'use strict';

const http = require('http');
const { app, setupWebSocket } = require('./core/app');
const { logger, cleanupRunLogs } = require('./logger');
const { initDatabase, getDatabase, closeDatabase } = require('./db');
const { createSystemConfigQueries } = require('./db/queries');
const { setToken, notifyToken, resolveToken } = require('./api/auth');
const { performBackup } = require('./backup');
const { getRuntime } = require('./runtime');
const crypto = require('crypto');

const args = process.argv.slice(2);
const tokenArg = args.find(arg => arg.startsWith('--api-token='));
const portArg = args.find(arg => arg.startsWith('--port='));
const explicitToken = tokenArg ? tokenArg.split('=')[1] : (process.env.API_TOKEN || null);
const port = portArg ? parseInt(portArg.split('=')[1], 10) : (process.env.PORT || 3000);

let schedulerStarted = false;
let server = null;

/**
 * Async bootstrap: init DB → reset stale projection → await reconcile → start scheduler → listen HTTP.
 * Wrapped in async IIFE because CommonJS has no top-level await.
 */
(async function bootstrap() {
  try {
    initDatabase();
  } catch (err) {
    logger.error({ err: err.message }, 'Failed to initialize database — application cannot start');
    process.exit(1);
  }

  const db = getDatabase();
  const systemConfigQueries = createSystemConfigQueries(db);

  const { token } = resolveToken({
    explicitToken,
    configQueries: systemConfigQueries,
    generate: () => crypto.randomBytes(32).toString('hex'),
  });

  setToken(token);
  notifyToken(token);

  // Reset stale profile projection on startup
  const staleProfiles = db.prepare("SELECT id FROM profiles WHERE status IN ('running', 'starting')").all();
  if (staleProfiles.length > 0) {
    db.prepare("UPDATE profiles SET status = 'stopped', pid = NULL WHERE status IN ('running', 'starting')").run();
    logger.info(`Сброшены ${staleProfiles.length} профилей со старыми статусами`);
  }

  try {
    const { resetStaleTasks } = require('./executor');
    resetStaleTasks(db);
  } catch (err) {
    logger.warn({ err: err.message }, 'Failed to reset stale run_tasks');
  }

  performBackup(db).catch(err => logger.warn(`Hot backup пропущен (некритично): ${err.message}`));

  try {
    const result = cleanupRunLogs({ activeRunId: null });
    if (result.removed > 0) {
      logger.info(`Очищены устаревшие run-логи: ${result.removed} каталогов, освобождено ${result.freedBytes} байт`);
    }
  } catch (err) {
    logger.warn(`Очистка run-логов при старте не удалась: ${err.message}`);
  }

  // Runtime reconcile — MUST complete before scheduler/server ready
  try {
    const runtime = getRuntime();
    const result = await runtime.reconcile();
    logger.info(`Runtime reconcile: ${result.resetCount} stale instances cleared`);
  } catch (err) {
    logger.warn({ err: err.message }, 'Runtime reconcile failed');
    // Policy: continue startup — in-memory registry starts empty, legacy projection already reset
  }

  // Start scheduler AFTER reconcile
  try {
    const scheduler = require('./scheduler');
    scheduler.start().then(() => { schedulerStarted = true; }).catch(err => {
      logger.error({ err: err.message }, 'Scheduler failed to start — automation disabled until restart');
    });
  } catch (err) {
    logger.error({ err: err.message }, 'Scheduler initialization error');
  }

  // Create HTTP server AFTER reconcile and scheduler start
  server = http.createServer(app);
  setupWebSocket(server);

  server.listen(port, '127.0.0.1', () => {
    logger.info(`Core-движок запущен на http://127.0.0.1:${port}`);
    logger.info(`WebSocket доступен на ws://127.0.0.1:${port}/ws`);
  });
})().catch(err => {
  logger.error({ err: err.message }, 'Bootstrap failed');
  process.exit(1);
});

/**
 * Idempotent bounded coordinated shutdown.
 * Blocks new starts → scheduler stop → runtime cleanup → HTTP close (bounded) → DB close → exit.
 */
let shutdownPromise = null;
async function shutdown(signal) {
  if (shutdownPromise) {
    return shutdownPromise;
  }

  shutdownPromise = (async () => {
    logger.info(`${signal} received — starting coordinated shutdown`);

    // 1. Stop scheduler
    try { require('./scheduler').stop(); } catch (_e) { /* ignore */ }

    // 2. Runtime coordinated shutdown (blocks new stops, stops instances)
    try {
      const runtime = getRuntime();
      const result = await runtime.coordinatedShutdown();
      logger.info(`Runtime shutdown: stopped ${result.stopped} browsers`);
    } catch (err) {
      logger.error({ err: err.message }, 'Runtime shutdown failed');
    }

    // 3. Close HTTP server with bounded fallback
    if (server) {
      await new Promise((resolve) => {
        if (!server.listening) {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          logger.warn('HTTP server close timeout — forcing');
          resolve();
        }, 5000);
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }

    // 4. Close DB
    try { closeDatabase(); } catch (_e) { /* ignore */ }

    logger.info('Shutdown complete');
    process.exit(0);
  })();

  return shutdownPromise;
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
