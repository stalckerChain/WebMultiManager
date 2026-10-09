'use strict';

/**
 * Injectable production bootstrap and shutdown.
 *
 * Single startup flow (CommonJS-safe, no top-level await):
 *   init DB/config/token
 *   -> reset stale legacy projection
 *   -> construct production browser composition and wire terminal handler
 *   -> await runtime.reconcile()
 *   -> start scheduler
 *   -> create/listen HTTP server
 *
 * reconcile() MUST settle (resolve or policy-controlled reject) before
 * scheduler start and server.listen. Fire-and-forget is forbidden.
 * Shutdown is single-flight and bounded: runtime cleanup + lifecycle
 * stopped transitions complete before DB close/process exit.
 */

function _defaultLogger() {
  try {
    return require('./logger').logger;
  } catch {
    return console;
  }
}

// WMM-20261010-01 slice 1: legacy automation freeze flag helper.
// Read once per process from env (never from request/DB); default off.
function _isLegacyAutomationEnabled() {
  // eslint-disable-next-line global-require
  const { isLegacyAutomationEnabled } = require('./core/legacy-automation-flag');
  return isLegacyAutomationEnabled();
}

/**
 * Run production bootstrap with injectable dependencies.
 * @param {Object} [deps]
 * @returns {Promise<{server: Object|null, schedulerStarted: boolean, composition: Object|null}>}
 */
async function runBootstrap(deps = {}) {
  const logger = deps.logger || _defaultLogger();
  const initDatabase = deps.initDatabase || require('./db').initDatabase;
  const getDatabase = deps.getDatabase || require('./db').getDatabase;
  const createSystemConfigQueries = deps.createSystemConfigQueries
    || require('./db/queries').createSystemConfigQueries;
  const resolveToken = deps.resolveToken || require('./api/auth').resolveToken;
  const setToken = deps.setToken || require('./api/auth').setToken;
  const notifyToken = deps.notifyToken || require('./api/auth').notifyToken;
  const generateToken = deps.generateToken || (() => require('crypto').randomBytes(32).toString('hex'));
  const compositionFactory = deps.compositionFactory
    || require('./browser-composition').createProductionBrowserComposition;
  const getRuntimeFn = deps.getRuntime
    || (() => require('./runtime').getBrowserRuntime());
  const scheduler = deps.scheduler || (() => { try { return require('./scheduler'); } catch { return null; } })();
  const createServer = deps.createServer || null;
  const listenServer = deps.listenServer || null;
  const port = deps.port != null ? deps.port : (process.env.PORT || 3000);
  // Bind host for container networks: default loopback (host-run posture
  // unchanged); the user runtime container sets MM_LISTEN_HOST=0.0.0.0 so the
  // published host-loopback port can reach the server. CDP/VNC/websockify
  // bindings are owned by LocalXvfbRuntime and stay 127.0.0.1 regardless.
  const host = deps.host != null ? deps.host : (process.env.MM_LISTEN_HOST || '127.0.0.1');

  initDatabase();

  const db = getDatabase();
  try { await new (require('./services/extension-catalogue').ExtensionCatalogue)({ db }).init(); } catch (err) { logger.warn({ err: err.message }, 'Extension catalogue reconciliation failed'); }
  const systemConfigQueries = createSystemConfigQueries(db);

  const { token } = resolveToken({
    explicitToken: deps.explicitToken !== undefined
      ? deps.explicitToken
      : ((() => {
        const args = process.argv.slice(2);
        const tokenArg = args.find((a) => a.startsWith('--api-token='));
        return tokenArg ? tokenArg.split('=')[1] : (process.env.API_TOKEN || null);
      })()),
    configQueries: systemConfigQueries,
    generate: generateToken,
  });

  setToken(token);
  notifyToken(token);

  // Reset stale legacy projection on startup.
  const resetStaleProjection = deps.resetStaleProjection || ((database) => {
    const stale = database.prepare("SELECT id FROM profiles WHERE status IN ('running', 'starting')").all();
    if (stale.length > 0) {
      database.prepare("UPDATE profiles SET status = 'stopped', pid = NULL WHERE status IN ('running', 'starting')").run();
      logger.info(`Сброшены ${stale.length} профилей со старыми статусами`);
    }
    return stale.length;
  });
  resetStaleProjection(db);

  // WMM-20261010-01 slice 1 (legacy automation freeze): the legacy
  // resetStaleTasks touches legacy run_tasks, which no writer produces under
  // the default freeze — there is nothing to reset. Gated behind the same
  // env flag (default off); opt-in restores the old behavior.
  const legacyAutomationEnabled = deps.legacyAutomationEnabled !== undefined
    ? !!deps.legacyAutomationEnabled
    : _isLegacyAutomationEnabled();

  // Automation executions cannot survive a process restart. Settle their
  // durable rows before this runtime is reported ready; no child is resumed.
  try {
    const { AutomationV1Executor } = require('./services/automation-v1-executor');
    new AutomationV1Executor({ db }).reconcile().catch((err) => {
      logger.warn({ err: err && err.message }, 'Automation runtime reconciliation failed');
    });
  } catch (err) {
    logger.warn({ err: err.message }, 'Automation runtime reconciliation failed');
  }

  if (!deps.skipExecutorReset && legacyAutomationEnabled) {
    try {
      const { resetStaleTasks } = deps.executorModule || require('./executor');
      resetStaleTasks(db);
    } catch (err) {
      logger.warn({ err: err.message }, 'Failed to reset stale run_tasks');
    }
  }

  if (!deps.skipBackup) {
    try {
      const performBackup = deps.performBackup || require('./backup').performBackup;
      performBackup(db).catch((err) => logger.warn(`Hot backup пропущен (некритично): ${err.message}`));
    } catch { /* ignore */ }
  }

  if (!deps.skipLogCleanup) {
    try {
      const cleanupRunLogs = deps.cleanupRunLogs || require('./logger').cleanupRunLogs;
      const result = cleanupRunLogs({ activeRunId: null });
      if (result.removed > 0) {
        logger.info(`Очищены устаревшие run-логи: ${result.removed} каталогов, освобождено ${result.freedBytes} байт`);
      }
    } catch (err) {
      logger.warn(`Очистка run-логов при старте не удалась: ${err.message}`);
    }
  }

  // Eager production composition: wire terminal handler BEFORE first start.
  let composition = null;
  try {
    composition = compositionFactory({
      extensionCatalogue: new (require('./services/extension-catalogue').ExtensionCatalogue)({ db }),
      ...(deps.compositionDeps || {}),
    });
  } catch (err) {
    logger.error({ err: err.message }, 'Browser composition failed — terminal events unwired');
    composition = null;
  }

  const runtime = (composition && composition.runtime) || getRuntimeFn();

  // MUST complete before scheduler/server ready.
  try {
    const result = await runtime.reconcile();
    logger.info(`Runtime reconcile: ${result.resetCount} stale instances cleared`);
  } catch (err) {
    // Policy: log the safe reason and continue only after catch.
    // In-memory registry starts empty; legacy projection was already reset.
    logger.warn({ err: err.message }, 'Runtime reconcile failed (in-memory limitation) — continuing with empty registry');
  }

  // Durable lifecycle reconcile (WMM-20260922-03 §4.3): settle unfinished
  // instance/lease rows before accepting lifecycle operations. Idempotent;
  // never touches another runtime (per-container SQLite volume).
  try {
    const service = composition && composition.service ? composition.service : null;
    if (service && typeof service.reconcile === 'function') {
      const settled = await service.reconcile();
      logger.info(`Lifecycle reconcile: ${settled.reconciled} settled, ${settled.restored} restored`);
    }
  } catch (err) {
    logger.warn({ err: err.message }, 'Lifecycle reconcile failed — continuing with empty registry');
  }

  // Start scheduler AFTER reconcile settles.
  let schedulerStarted = false;
  if (scheduler && typeof scheduler.start === 'function' && !deps.skipScheduler && legacyAutomationEnabled) {
    try {
      await scheduler.start();
      schedulerStarted = true;
    } catch (err) {
      logger.error({ err: err.message }, 'Scheduler failed to start — automation disabled until restart');
    }
  } else if (scheduler && typeof scheduler.start === 'function' && !deps.skipScheduler && !legacyAutomationEnabled) {
    logger.info('Legacy automation scheduler skipped (freeze slice 1)');
  }

  // WMM-20261009-03: v1 dispatch loop. Legacy scheduler ведёт legacy-таблицы;
  // v1 оживляет grant-gated dispatch (offer/grant/poll/executor). Fail-closed:
  // вне runtime-контейнера env нет → v1 молча не стартует. Kill-switch
  // WEBMM_SCHEDULER_V1_ENABLED=0/false выключает; deps.skipScheduler гасит оба.
  let runtimeSchedulerV1 = null;
  if (!deps.skipScheduler) {
    const v1Enabled = deps.runtimeSchedulerV1Enabled !== undefined
      ? !!deps.runtimeSchedulerV1Enabled
      : (() => {
        const flag = String(process.env.WEBMM_SCHEDULER_V1_ENABLED || '').toLowerCase();
        return !(flag === '0' || flag === 'false');
      })();
    const v1UserId = process.env.WEBMM_USER_ID;
    const v1Token = process.env.API_TOKEN;
    if (!v1Enabled) {
      logger.info('Runtime scheduler v1 disabled via WEBMM_SCHEDULER_V1_ENABLED');
    } else if (!v1UserId || !v1Token) {
      // Fail-closed: dev host-процессы/тесты без env не меняют поведения.
      logger.info('Runtime scheduler v1 skipped (no WEBMM_USER_ID/API_TOKEN env)');
    } else {
      let userIdValid = false;
      try {
        require('./control-plane/user-ids').assertValidUserId(v1UserId);
        userIdValid = true;
      } catch {
        logger.warn('Runtime scheduler v1 skipped (invalid WEBMM_USER_ID)');
      }
      if (userIdValid) {
        try {
          const factory = deps.runtimeSchedulerV1Factory
            || require('./scheduler/scheduler-v1-integration').createRuntimeScheduler;
          // WMM-20261009-04: тик заминает runs через локальный v1-executor
          // (snapshot из каталога, automation lease), а не legacy launchRun.
          const executor = deps.automationExecutor || (() => {
            const { AutomationV1Executor } = require('./services/automation-v1-executor');
            return new AutomationV1Executor();
          })();
          runtimeSchedulerV1 = await factory({
            controlPlaneBaseUrl: process.env.WEBMM_CP_INTERNAL_URL || 'http://webmm-control-plane:3101',
            runtimeToken: v1Token,
            userId: v1UserId,
            runtimeId: process.env.HOSTNAME || 'runtime',
            executor,
            catalogueRoot: process.env.WEBMM_CATALOGUE_ROOT || process.env.WEBMM_AUTOMATION_ROOT,
          });
          await runtimeSchedulerV1.start();
          if (deps.onRuntimeSchedulerV1Started) deps.onRuntimeSchedulerV1Started(runtimeSchedulerV1);
        } catch (err) {
          logger.error({ err: err.message }, 'Runtime scheduler v1 failed to start — legacy scheduler unaffected');
          runtimeSchedulerV1 = null;
        }
      }
    }
  }

  // Create/listen HTTP server AFTER reconcile and scheduler start.
  let server = null;
  if (createServer || listenServer) {
    if (createServer) {
      server = createServer();
    }
    if (listenServer && server) {
      await listenServer(server, port);
    }
  } else if (!deps.skipServer) {
    const http = require('http');
    const { app, setupWebSocket } = require('./core/app');
    server = http.createServer(app);
    setupWebSocket(server);
    // Private runtime stream bridge (WMM-20260925-02 §4.4): Bearer-guarded
    // upgrade route dialling only the validated loopback websockify target.
    // Never a public API; attach is additive and ignores foreign paths.
    try {
      const { attachStreamBridge } = deps.attachStreamBridge
        ? { attachStreamBridge: deps.attachStreamBridge }
        : require('./api/stream-bridge');
      if (server && typeof server.on === 'function') {
        attachStreamBridge(server);
      }
    } catch (err) {
      logger.warn({ err: err.message }, 'Stream bridge attach failed — stream upgrades disabled');
    }
    await new Promise((resolve) => {
      server.listen(port, host, () => {
        // Readiness is signalled without an endpoint shape: raw ws:// URLs
        // must never reach container logs (WMM-20260930-01 leak gate).
        logger.info('Core-движок запущен');
        resolve();
      });
    });
  }

  return { server, schedulerStarted, composition, runtime, runtimeSchedulerV1 };
}

/**
 * Create a single-flight bounded shutdown handler.
 * Order: scheduler stop -> runtime coordinatedShutdown -> lifecycle stopped
 * transitions for each managed profile -> bounded HTTP close -> DB close.
 * @param {Object} [deps]
 * @returns {{shutdown: Function, getPromise: Function}}
 */
function createShutdownHandler(deps = {}) {
  const logger = deps.logger || _defaultLogger();
  const getScheduler = deps.getScheduler || (() => { try { return require('./scheduler'); } catch { return null; } });
  // WMM-20261009-03: handle v1 останавливается в shutdown рядом с legacy.
  // Инжектится из index.js (результат runBootstrap); дефолт — прямой require
  // для симметрии с getScheduler, когда handle не передан явно.
  const getRuntimeSchedulerV1 = deps.getRuntimeSchedulerV1 || (() => null);
  const getRuntimeFn = deps.getRuntime
    || (() => require('./runtime').getBrowserRuntime());
  const getComposition = deps.getComposition || null;
  const closeDatabase = deps.closeDatabase || require('./db').closeDatabase;
  const getServer = deps.getServer || (() => null);
  const exitFn = deps.exitFn || ((code) => process.exit(code));
  const httpCloseTimeoutMs = deps.httpCloseTimeoutMs || 5000;

  let shutdownPromise = null;

  async function shutdown(signal) {
    if (shutdownPromise) {
      return shutdownPromise;
    }
    shutdownPromise = (async () => {
      logger.info(`${signal} received — starting coordinated shutdown`);

      try {
        const scheduler = getScheduler();
        if (scheduler && typeof scheduler.stop === 'function') {
          scheduler.stop();
        }
      } catch { /* ignore */ }

      // WMM-20261009-03: остановить v1 dispatch loop рядом с legacy.
      // Идемпотентно (тик проверяет stopped); ошибка stop не блокирует shutdown.
      try {
        const runtimeSchedulerV1 = getRuntimeSchedulerV1();
        if (runtimeSchedulerV1 && typeof runtimeSchedulerV1.stop === 'function') {
          runtimeSchedulerV1.stop();
        }
      } catch { /* ignore */ }

      // Stream bridges close before runtime teardown (WMM-20260925-02 §4.5):
      // affected viewers disconnect, browsers keep their lease/process state
      // for the normal stop path below.
      try {
        require('./api/stream-bridge').closeAllStreamBridges();
      } catch { /* ignore */ }

      let details = [];
      try {
        const runtime = getRuntimeFn();
        const result = await runtime.coordinatedShutdown();
        details = result.details || [];
        logger.info(`Runtime shutdown: stopped ${result.stopped} browsers`);
      } catch (err) {
        logger.error({ err: err.message }, 'Runtime shutdown failed');
      }

      // Lifecycle stopped transitions BEFORE DB close.
      try {
        let service = deps.lifecycleService || null;
        if (!service && getComposition) {
          service = getComposition().service;
        }
        if (!service) {
          try {
            service = require('./browser-composition').createProductionBrowserComposition().service;
          } catch { /* ignore */ }
        }
        if (service && details.length > 0) {
          for (const d of details) {
            try {
              service.transitionProfileToStopped({
                type: 'shutdown',
                browserInstanceId: d.browserInstanceId,
                profileId: d.profileId,
              });
            } catch { /* per-profile best effort */ }
          }
        }
      } catch { /* ignore */ }

      const server = getServer();
      if (server) {
        await new Promise((resolve) => {
          try {
            if (!server.listening) {
              resolve();
              return;
            }
          } catch {
            resolve();
            return;
          }
          const timer = setTimeout(() => {
            logger.warn('HTTP server close timeout — forcing');
            resolve();
          }, httpCloseTimeoutMs);
          if (timer.unref) timer.unref();
          server.close(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }

      try { closeDatabase(); } catch { /* ignore */ }

      logger.info('Shutdown complete');
      if (!deps.noExit) {
        exitFn(0);
      }
      return { stopped: details.length };
    })();
    return shutdownPromise;
  }

  function getPromise() {
    return shutdownPromise;
  }

  return { shutdown, getPromise };
}

module.exports = { runBootstrap, createShutdownHandler };
