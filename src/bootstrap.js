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

/**
 * Run production bootstrap with injectable dependencies.
 * @param {Object} [deps]
 * @returns {Promise<{server: Object|null, composition: Object|null, runtime: Object|null, runtimeSchedulerV1: Object|null}>}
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
  const createServer = deps.createServer || null;
  const listenServer = deps.listenServer || null;
  const port = deps.port != null ? deps.port : (process.env.PORT || 3000);
  // Bind host for container networks: default loopback (host-run posture
  // unchanged); the user runtime container sets MM_LISTEN_HOST=0.0.0.0 so the
  // published host-loopback port can reach the server. CDP/VNC/websockify
  // bindings are owned by LocalXvfbRuntime and stay 127.0.0.1 regardless.
  const host = deps.host != null ? deps.host : (process.env.MM_LISTEN_HOST || '127.0.0.1');

  // WMM-20261014-05: handle периодического бэкап-loop'а (останавливается
  // в shutdown). null до старта / при сбое.
  let backupLoop = null;

  // WMM-20261216-02: handle лупа log-retention-очистки (24ч, тот же
  // жизненный цикл, что и backup loop).
  let logCleanupLoop = null;

  // WMM-20261014-07: staged-restore применяется ДО initDatabase, когда
  // writer'а ещё нет (маркер + staged в volume). Fail-safe живого старта:
  // любая неудачная ветка съедает маркер и boot продолжается на живой БД.
  if (!deps.skipRestore) {
    try {
      const applyRestore = deps.applyPendingRestore || require('./backup/restore').applyPendingRestore;
      const getDbPath = deps.getDbPath || require('./db').getDbPath;
      const getBackupDirFn = deps.getBackupDir || require('./backup').getBackupDir;
      await applyRestore({
        backupDir: getBackupDirFn(),
        liveDbPath: getDbPath(),
        appTables: require('./backup/restore').RUNTIME_APP_TABLES,
        logger,
      });
      // Retention-проход: staged-мусор старше 7 дней.
      const sweep = deps.sweepRestoreDir || require('./backup/restore').sweepRestoreDir;
      sweep(getBackupDirFn());
    } catch (err) {
      logger.warn({ err: err.message }, 'Restore boot hook failed (некритично)');
    }
  }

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

  // WMM-20261010-04 slice 2: the legacy resetStaleTasks (run_tasks) and the
  // legacy scheduler start gate are deleted — the legacy automation surface
  // no longer exists. Automation reconcile/scheduling is v1-only below.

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

  if (!deps.skipBackup) {
    try {
      const performBackup = deps.performBackup || require('./backup').performBackup;
      performBackup(db).catch((err) => logger.warn(`Hot backup пропущен (некритично): ${err.message}`));
    } catch { /* ignore */ }
    // WMM-20261014-05: периодические бэкапы внутри контейнера. Boot-вызов
    // выше (первый снапшот сразу) не трогаем — loop доливает следующие по
    // интервалу (24ч дефолт). Best-effort: сбой loop'а не блокирует boot.
    try {
      backupLoop = deps.startBackupLoop
        ? deps.startBackupLoop({ db, logger })
        : require('./backup').startBackupLoop({ db, logger });
    } catch (err) {
      logger.warn({ err: err.message }, 'Backup loop не запущен (некритично)');
    }
  }

  if (!deps.skipLogCleanup) {
    // WMM-20261216-02 (TS §23.4): boot-триггер очистки ВСЕГО log root
    // (runs/* + profile_*.log) через guarded single-flight runner — тот же
    // движок, что луп и ручной POST. active-исключения берутся из БД.
    try {
      const runLogCleanup = deps.runLogCleanup || require('./logger').runLogCleanup;
      const configQueries = require('./db/queries').createSystemConfigQueries(db);
      const result = runLogCleanup({ db, configQueries, logger });
      if (result.removed > 0) {
        logger.info(`Очищены устаревшие логи: ${result.removed} файлов, освобождено ${result.freed_bytes} байт`);
      }
    } catch (err) {
      logger.warn(`Очистка логов при старте не удалась: ${err.message}`);
    }
    // WMM-20261216-02: периодическая очистка внутри контейнера (24ч —
    // константа; getConf читает KV на КАЖДОМ тике — свежий PUT применяется
    // без рестарта). Best-effort.
    try {
      const configQueries = require('./db/queries').createSystemConfigQueries(db);
      const { readLogRetention } = require('./logger');
      const getConf = () => readLogRetention(configQueries);
      logCleanupLoop = deps.startLogCleanupLoop
        ? deps.startLogCleanupLoop({ db, configQueries, getConf, logger })
        : require('./logger').startLogCleanupLoop({ db, configQueries, getConf, logger });
    } catch (err) {
      logger.warn({ err: err.message }, 'Log cleanup loop не запущен (некритично)');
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
  // WMM-20261010-04 slice 2: the legacy scheduler (src/scheduler/index.js,
  // legacy run_tasks tables) is deleted. Only the v1 dispatch loop remains;
  // deps.skipScheduler gates it (previously gated both).

  // WMM-20261009-03: v1 dispatch loop (grant-gated dispatch:
  // offer/grant/poll/executor). Fail-closed: вне runtime-контейнера env
  // нет → v1 молча не стартует. Kill-switch WEBMM_SCHEDULER_V1_ENABLED=0/
  // false выключает; deps.skipScheduler гасит единственный scheduler.
  let runtimeSchedulerV1 = null;
  let telegramNotifier = null;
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

    // WMM-20261014-01: start the telegram notifier (slice 1 — one-way
    // sends). No-op when disabled or no token (zero subscriptions, zero
    // egress); hot-reload happens on the settings PUT. The notifier is
    // stopped on the shutdown path (createShutdownHandler). The whole
    // block is best-effort: a notifier failure (e.g. no DB in a partial
    // bootstrap) never blocks the scheduler or the server.
    try {
      telegramNotifier = deps.telegramNotifier || require('./notify/telegram').getTelegramNotifier();
      // WMM-20261014-04: wire the live-executor holder so the Telegram
      // «Стоп» callback cancels through the SAME executor instance the
      // runtime router drives (in-process, no self-HTTP). Best-effort:
      // the app module may not export the router in partial bootstraps.
      try {
        const { automationRuntimeRouter } = require('./core/app');
        if (automationRuntimeRouter && typeof automationRuntimeRouter.getActiveExecutor === 'function') {
          telegramNotifier.getActiveExecutor = automationRuntimeRouter.getActiveExecutor;
        }
      } catch { /* router not mounted — stop callbacks degrade to «недоступен» */ }
      telegramNotifier.start();
    } catch (err) {
      logger.error({ err: err.message }, 'Telegram notifier failed to start — notifications disabled');
      telegramNotifier = null;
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

  return { server, composition, runtime, runtimeSchedulerV1, telegramNotifier, backupLoop, logCleanupLoop };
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
  // WMM-20261009-03: handle v1 останавливается в shutdown. Инжектится из
  // index.js (результат runBootstrap); дефолт — null когда handle не передан.
  const getRuntimeSchedulerV1 = deps.getRuntimeSchedulerV1 || (() => null);
  // WMM-20261014-01: telegram notifier stop (unsubscribes from the event
  // registry — sends cease). Injected from index.js alongside the v1 handle.
  const getTelegramNotifier = deps.getTelegramNotifier || (() => null);
  // WMM-20261014-05: stop периодического бэкап-loop'а (unref-таймер и так
  // не держит процесс, но явный stop исключает тик посреди shutdown).
  const getBackupLoop = deps.getBackupLoop || (() => null);
  // WMM-20261216-02: stop лупа log-retention-очистки — никакой тик очистки
  // посреди DB/runtime teardown.
  const getLogCleanupLoop = deps.getLogCleanupLoop || (() => null);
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

      // WMM-20261010-04 slice 2: the legacy scheduler stop was removed with
      // the legacy scheduler module. v1 dispatch loop stop below is the only
      // scheduler shutdown step (idempotent; stop errors don't block shutdown).
      try {
        const runtimeSchedulerV1 = getRuntimeSchedulerV1();
        if (runtimeSchedulerV1 && typeof runtimeSchedulerV1.stop === 'function') {
          runtimeSchedulerV1.stop();
        }
      } catch { /* ignore */ }

      // WMM-20261014-01: stop the telegram notifier before the runtime
      // teardown — no notification may be sent for anything that happens
      // during shutdown.
      try {
        const notifier = getTelegramNotifier();
        if (notifier && typeof notifier.stop === 'function') notifier.stop();
      } catch { /* ignore */ }

      // WMM-20261014-05: stop the in-container backup loop — no periodic
      // snapshot may start while DB/runtime teardown is in progress.
      try {
        const loop = getBackupLoop();
        if (loop && typeof loop.stop === 'function') loop.stop();
      } catch { /* ignore */ }

      // WMM-20261216-02: stop the log cleanup loop alongside — no cleanup
      // tick may touch the log root while teardown is in progress.
      try {
        const loop = getLogCleanupLoop();
        if (loop && typeof loop.stop === 'function') loop.stop();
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
