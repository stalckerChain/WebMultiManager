/**
 * Application entry point (CommonJS, no top-level await).
 */

'use strict';

const crypto = require('crypto');
const { logger } = require('./logger');
const { runBootstrap, createShutdownHandler } = require('./bootstrap');

const args = process.argv.slice(2);
const tokenArg = args.find(arg => arg.startsWith('--api-token='));
const portArg = args.find(arg => arg.startsWith('--port='));
const explicitToken = tokenArg ? tokenArg.split('=')[1] : (process.env.API_TOKEN || null);
const port = portArg ? parseInt(portArg.split('=')[1], 10) : (process.env.PORT || 3000);

let server = null;
let runtimeSchedulerV1 = null;
let telegramNotifier = null;
let backupLoop = null;
let logCleanupLoop = null;

/**
 * Async bootstrap: init DB → reset stale projection → eager composition wiring
 * → await reconcile → start scheduler → listen HTTP.
 * Wrapped in async IIFE because CommonJS has no top-level await.
 */
(async function bootstrap() {
  const result = await runBootstrap({
    logger,
    explicitToken,
    port,
    generateToken: () => crypto.randomBytes(32).toString('hex'),
  });
  server = result.server;
  runtimeSchedulerV1 = result.runtimeSchedulerV1 || null;
  telegramNotifier = result.telegramNotifier || null;
  backupLoop = result.backupLoop || null;
  logCleanupLoop = result.logCleanupLoop || null;
})().catch(err => {
  logger.error({ err: err.message }, 'Bootstrap failed');
  process.exit(1);
});

/**
 * Idempotent bounded coordinated shutdown.
 * Runtime cleanup + lifecycle projection transitions complete before DB close.
 */
const { shutdown } = createShutdownHandler({
  logger,
  getServer: () => server,
  getRuntimeSchedulerV1: () => runtimeSchedulerV1,
  getTelegramNotifier: () => telegramNotifier,
  getBackupLoop: () => backupLoop,
  getLogCleanupLoop: () => logCleanupLoop,
});

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

module.exports = { shutdown };
