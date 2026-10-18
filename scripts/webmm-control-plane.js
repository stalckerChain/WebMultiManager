'use strict';

/**
 * Minimal control-plane server entry (WMM-20260921-01 §4.1/§4.3).
 *
 * Non-root, no Docker socket. Exposes only the task's public endpoints via
 * /api/v1 (login/logout/me, my runtime ensure/status/stop, narrow operator
 * users). Runs boot bootstrap + reconcile, then listens on loopback.
 *
 * Env:
 *   WEBMM_CP_PORT / PORT            default 3101
 *   WEBMM_CP_DB_PATH                control-plane DB file
 *   WEBMM_BOOTSTRAP_ADMIN_LOGIN / _PASSWORD (first boot on empty DB only)
 *   WEBMM_PROVISIONER_SOCKET / _TOKEN / _TIMEOUT_MS
 *   WEBMM_RUNTIME_AUTH_KEY    per-deployment master key for runtime gateway (required)
 *   WEBMM_CP_PUBLIC_ORIGIN    exact public HTTPS origin (required in production)
 *   WEBMM_CP_DEV_MODE         true only for explicit loopback HTTP development
 *   WEBMM_CATALOGUE_ROOT      absolute operator catalogue source root (default ./automation)
 *   WEBMM_CP_POLICY_PATH      absolute enabled-projects.txt path
 *                             (default <control-plane DB dir>/policy/enabled-projects.txt)
 */

const express = require('express');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { initControlPlaneDb } = require('../src/control-plane/db');
const { ensureBootstrapAdmin } = require('../src/control-plane/users');
const { createControlPlaneRouter } = require('../src/control-plane/routes');
const { reconcileOnBoot } = require('../src/control-plane/reconcile');
const registry = require('../src/control-plane/registry');
const { callProvisioner, provisionerConfigFromEnv } = require('../src/control-plane/provisioner-client');
const { requireRuntimeAuthKey } = require('../src/runtime-auth');
const { cleanupStreamTickets } = require('../src/control-plane/stream-tickets');
const { createStreamRegistry, attachStreamGateway } = require('../src/control-plane/stream-gateway');
const { createInternalSchedulerRouter } = require('../src/control-plane/internal-scheduler-routes');
const arbiter = require('../src/control-plane/scheduler-arbiter');

function getLogger() {
  try { return require('../src/logger').logger; } catch { return console; }
}

/**
 * CP staged-restore на boot (WMM-20261014-07): применяется ДО
 * initControlPlaneDb, когда writer'а ещё нет. Fail-safe живого старта:
 * любая неудачная ветка съедает маркер и control plane продолжает
 * стартовать на живой БД. Именованная функция (не инлайн в main) —
 * тестируется на tmp-каталогах без подъёма процесса.
 *
 * @param {object} opts
 * @param {string|null} opts.cpDbPath  WEBMM_CP_DB_PATH (или null → dataDir)
 * @param {Function} opts.getBackupDir базовый каталог бэкапов (fallback)
 * @param {object} opts.logger
 */
async function applyCpRestoreOnBoot({ cpDbPath, getBackupDir, logger }) {
  const restore = require('../src/backup/restore');
  const base = cpDbPath
    ? path.dirname(cpDbPath)
    : getBackupDir().replace(/[\\/]backups$/, '');
  const cpBackupDir = path.join(base, 'backups');
  const cpLiveDbPath = cpDbPath
    ? cpDbPath
    : path.join(base, 'control-plane.db');
  await restore.applyPendingRestore({
    backupDir: cpBackupDir,
    liveDbPath: cpLiveDbPath,
    appTables: restore.CP_APP_TABLES,
    logger,
  });
  // Retention-проход: staged-мусор старше 7 дней.
  restore.sweepRestoreDir(cpBackupDir);
}

async function main() {
  const logger = getLogger();
  const port = Number(process.env.WEBMM_CP_PORT || process.env.PORT || 3101);
  const host = process.env.WEBMM_CP_HOST || '127.0.0.1';
  // Production compose passes the exact host value used for its /automation
  // bind source. A relative value could resolve differently than the host
  // provisioner's mount, so refuse to serve it.
  if (process.env.WEBMM_HOST_AUTOMATION_ROOT !== undefined) {
    const path = require('path');
    if (!path.isAbsolute(process.env.WEBMM_HOST_AUTOMATION_ROOT)) {
      logger.error({ component: 'control-plane' }, 'WEBMM_AUTOMATION_ROOT must be an absolute host path (fails closed)');
      process.exit(1);
    }
  }
  let runtimeAuthKey;
  try {
    runtimeAuthKey = requireRuntimeAuthKey(process.env);
  } catch {
    logger.error({ component: 'control-plane' }, 'WEBMM_RUNTIME_AUTH_KEY is required (min 32 bytes entropy), fails closed');
    process.exit(1);
  }
  // WMM-20261014-07: staged-restore применяется ДО initControlPlaneDb,
  // когда writer'а ещё нет (маркер + staged в volume рядом с CP-БД).
  // Fail-safe живого старта: любая неудачная ветка съедает маркер и
  // control plane продолжает стартовать на живой БД.
  try {
    await applyCpRestoreOnBoot({
      cpDbPath: process.env.WEBMM_CP_DB_PATH || null,
      getBackupDir: require('../src/backup').getBackupDir,
      logger,
    });
  } catch (err) {
    logger.warn({ component: 'control-plane', err: err.message }, 'Restore boot hook failed (некритично)');
  }
  const database = initControlPlaneDb();
  // Catalogue policy roots (WMM-20260929-01 §4.2): resolve + validate before
  // listening; invalid absolute paths fail closed. Missing catalogue scans
  // as empty; missing policy reads as empty enabled list.
  try {
    const cataloguePolicy = require('../src/control-plane/catalogue-policy');
    const catalogueRoot = cataloguePolicy.getCatalogueRoot(process.env);
    const policyPath = cataloguePolicy.getPolicyPath(process.env);
    const fs = require('fs');
    const path = require('path');
    fs.mkdirSync(path.dirname(policyPath), { recursive: true, mode: 0o700 });
    const records = cataloguePolicy.scanCatalogue(catalogueRoot);
    const validCount = [...records.values()].filter((r) => r.valid).length;
    const policy = cataloguePolicy.readPolicy(policyPath, new Set([...records.values()].filter((r) => r.valid).map((r) => r.projectId)));
    logger.info({ component: 'control-plane', catalogueProjects: records.size, validProjects: validCount, enabledProjects: policy.enabledIds.length, policyMalformed: policy.malformed }, 'Catalogue policy ready');
  } catch (err) {
    logger.error({ component: 'control-plane', code: err.code || 'CATALOGUE_CONFIG' }, 'Invalid catalogue/policy configuration (fails closed)');
    process.exit(1);
  }
  // Persistent unused tickets survive a control-plane restart by design;
  // bounded cleanup removes only rows beyond their 24 h retention window.
  try { cleanupStreamTickets(database); } catch { /* startup stays available */ }
  try {
    const boot = ensureBootstrapAdmin(database, process.env);
    if (boot.created) logger.info({ component: 'control-plane' }, 'Bootstrap administrator created');
  } catch (err) {
    logger.error({ component: 'control-plane', code: err.code }, 'Bootstrap failed (fails closed on empty DB)');
    process.exit(1);
  }
  const provisionerConfig = provisionerConfigFromEnv(process.env);
  const provisionerCall = (method, params) => callProvisioner({
    socketPath: provisionerConfig.socketPath,
    authToken: provisionerConfig.authToken,
    method,
    params,
    timeoutMs: provisionerConfig.timeoutMs,
  });
  try {
    await reconcileOnBoot({ database, provisionerCall, listEntries: registry.listEntries, setState: registry.setState });
  } catch { /* reconcile already logs; boot continues with registry truth */ }

  // WMM-20261014-05: периодические бэкапы CP-БД внутри контейнера. Тот же
  // модуль, что и у runtime; каталог — <WEBMM_CP_DB_PATH dir>/backups (или
  // <dataDir>/backups). Best-effort: сбой loop'а не роняет control plane.
  let backupLoop = null;
  try {
    const cpDbPath = process.env.WEBMM_CP_DB_PATH;
    const backupModule = require('../src/backup');
    backupLoop = backupModule.startBackupLoop({
      db: database,
      getBackupDir: () => {
        const path = require('path');
        const base = cpDbPath
          ? path.dirname(cpDbPath)
          : backupModule.getBackupDir().replace(/[\\/]backups$/, '');
        return path.join(base, 'backups');
      },
      logger,
    });
  } catch (err) {
    logger.warn({ component: 'control-plane', err: err.message }, 'Backup loop не запущен (некритично)');
  }
  const app = express();
  const streamRegistry = createStreamRegistry();
  // 1 MiB parser cap so the bounded batch import workflow (§5.1, max 1 MiB /
  // 500 items) can reach the router; every profile route enforces its own
  // tighter body limit (64 KiB, 1 MiB for batch) with INVALID_PROFILE_INPUT.
  app.use(express.json({ limit: '1mb' }));
  app.get('/health', (req, res) => res.json({ status: 'ok', component: 'control-plane' }));
  // WMM-20261016-01: health split — same shapes as the runtime side
  // (src/core/app.js). Public (loopback) position, same as legacy /health.
  // live: process up, no DB touch (grep gate — no db require in the route).
  app.get('/health/live', (req, res) => res.json({ status: 'ok' }));
  // ready: process up AND the control-plane DB handle is open — a single
  // prepared SELECT 1, fail-closed 503 without stack/paths.
  app.get('/health/ready', (req, res) => {
    try {
      const { getControlPlaneDb } = require('../src/control-plane/db');
      getControlPlaneDb().prepare('SELECT 1').get();
      return res.json({ status: 'ok', checks: { database: 'ok' } });
    } catch {
      return res.status(503).json({ status: 'unavailable', checks: { database: 'error' } });
    }
  });
  app.use('/api/v1', createControlPlaneRouter({ provisioner: provisionerConfig, runtimeAuthKey, streamRegistry }));
  // WMM-20261007-01: internal runtime -> control-plane scheduler endpoints.
  // Authenticated by per-runtime HMAC token, not sessions. No user-facing API.
  app.use('/internal/scheduler', createInternalSchedulerRouter({ runtimeAuthKey }));
  // WMM-20261007-01: start the host-arbiter loop now that the DB is initialized
  // and the HTTP server is about to listen.
  const arbiterHandle = arbiter.startArbiterLoop(database, ({ grantsIssued, paused }) => {
    if (grantsIssued > 0 || paused) {
      logger.info({ component: 'arbiter', grantsIssued, paused }, 'Arbiter step complete');
    }
  });
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    logger.error({ component: 'control-plane', err: err.message, method: req.method, url: req.url, contentType: req.get('content-type'), contentLength: req.get('content-length') }, 'Unhandled control-plane error');
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Internal error' } });
  });
  const server = http.createServer(app);
  // Construction validates the required Origin policy before this process
  // starts listening.
  attachStreamGateway(server, { runtimeAuthKey, streamRegistry });
  await new Promise((resolve) => server.listen(port, host, resolve));
  logger.info(`control-plane listening on http://${host}:${port}`);
  const shutdown = () => {
    arbiterHandle.stop();
    // WMM-20261014-05: stop CP backup loop before server close.
    try { if (backupLoop) backupLoop.stop(); } catch { /* ignore */ }
    try { streamRegistry.closeAll(); } catch { /* ignore */ }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  return { app, server, database };
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`webmm-control-plane failed: ${err.message}\n`);
    process.exit(1);
  });
}

module.exports = { main, applyCpRestoreOnBoot };
