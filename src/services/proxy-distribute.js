const { randomUUID } = require('crypto');
const { logger } = require('../logger');

// WMM-20261013-02: фоновая операция распределения прокси (порт MM P-1).
// Реестр in-memory (прецедент setupReservations в src/api/internal.js) +
// воркер-пул шириной parallel. Никаких новых зависимостей: пул ~30 строк.
// Ни credentials, ни proxy-строк в ответах и логах — только ids/счётчики.
// Проверка идёт через инжектируемый checker-seam: тесты гоняют стабы,
// живых вызовов api.ipify.org в тестах нет.

const DEFAULT_PARALLEL = 5;
const MIN_PARALLEL = 1;
const MAX_PARALLEL = 10;

function clampParallel(value) {
  const n = parseInt(value, 10);
  if (!Number.isInteger(n) || n < MIN_PARALLEL || n > MAX_PARALLEL) return DEFAULT_PARALLEL;
  return n;
}

// Бюджет дедлайна как в MM: ceil(N*10s/parallel) + 60s запаса.
function computeBudgetMs(proxyCount, parallel) {
  const p = clampParallel(parallel);
  const perBatch = Math.ceil(Math.max(0, Number(proxyCount) || 0) * 10 / p);
  return (perBatch + 60) * 1000;
}

const OP_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isValidOperationId(value) {
  return typeof value === 'string' && OP_UUID_RE.test(value);
}

// Production-эквивалент performProxyCheck из legacy src/api/proxies.js
// (rotate + 3с sleep + check на примитивах src/proxy). Timezone здесь
// намеренно НЕ вызывается (персист только is_active/last_ip).
function createDefaultCheckFn() {
  return async function checkProxyForDistribute(proxy) {
    const { rotateProxy, checkProxy } = require('../proxy');
    if (proxy.proxy_rotation_url) {
      await rotateProxy(proxy.proxy_rotation_url);
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
    return checkProxy({
      type: proxy.type,
      host: proxy.host,
      port: proxy.port,
      username: proxy.username,
      password: proxy.password,
    });
  };
}

// Персист результата одной проверки (эквивалент persistProxyCheckResult без
// timezone). better-sqlite3 синхронные записи из воркеров сериализуются
// event loop; параллельность — только в сетевом ожидании checkFn.
function createDefaultPersistFn(deps) {
  return function persistCheckResult(proxy, result) {
    const { proxyQueries, db } = deps;
    if (result && result.ok) {
      proxyQueries.updateLastIp(proxy.id, result.ip);
      proxyQueries.updateActive(proxy.id, true);
      if (result.detectedType && result.detectedType !== proxy.type) {
        db.prepare('UPDATE proxies SET type = ? WHERE id = ?').run(result.detectedType, proxy.id);
      }
    } else {
      proxyQueries.updateActive(proxy.id, false);
    }
  };
}

function serializeOperation(op) {
  const snapshot = {
    operation_id: op.id,
    mode: op.mode,
    state: op.state,
    checked_count: op.checkedCount,
    working_count: op.workingCount,
    failed_count: op.failedCount,
    profiles_count: op.profilesCount,
    proxy_count: op.proxyCount,
    parallel: op.parallel,
    truncated: op.truncated,
    updated_at: op.updatedAt,
  };
  // working_proxy_ids — только в terminal states; никаких proxy-строк и
  // credentials.
  if (op.state !== 'running') {
    snapshot.working_proxy_ids = [...op.workingProxyIds];
  }
  return snapshot;
}

function alreadyRunningError(op) {
  const err = new Error('Проверка прокси уже выполняется');
  err.code = 'ALREADY_RUNNING';
  err.operationId = op.id;
  return err;
}

function notFoundError(message) {
  const err = new Error(message || 'Операция не найдена');
  err.code = 'NOT_FOUND';
  return err;
}

function noDataError() {
  const err = new Error('Активной операции распределения нет');
  err.code = 'NO_DATA';
  return err;
}

function invalidDistributeInput(message) {
  const err = new Error(message || 'Некорректный ввод распределения');
  err.code = 'INVALID_DISTRIBUTE_INPUT';
  return err;
}

function createDistributeEngine(options = {}) {
  const registry = { current: null };
  const nowFn = options.now || Date.now;

  async function runOperation(op, ctx) {
    const { checkFn, persistFn, logger: log } = ctx;
    let cursor = 0;

    const worker = async () => {
      for (;;) {
        if (op.stopped || nowFn() >= op.deadlineAt) return;
        const index = cursor;
        if (index >= op.sourceRows.length) return;
        cursor = index + 1;
        const proxy = op.sourceRows[index];
        let result;
        try {
          result = await checkFn(proxy);
        } catch {
          result = { ok: false };
        }
        op.checkedCount += 1;
        op.updatedAt = new Date(nowFn()).toISOString();
        try {
          persistFn(proxy, result);
        } catch (err) {
          // Персист не должен ронять операцию: счётчик failed уже посчитан
          // по result; ошибка БД логируется без данных прокси.
          log.warn({ operationId: op.id, error: err.message }, 'Distribute persist failed');
        }
        if (result && result.ok) {
          op.workingCount += 1;
          op.workingProxyIds.push(proxy.id);
        } else {
          op.failedCount += 1;
        }
      }
    };

    await Promise.all(Array.from({ length: op.parallel }, () => worker()));

    const timedOut = nowFn() >= op.deadlineAt;
    op.truncated = !op.stopped && timedOut && op.checkedCount < op.sourceRows.length;
    op.state = op.stopped ? 'stopped' : 'completed';
    op.updatedAt = new Date(nowFn()).toISOString();
    log.info(
      { operationId: op.id, mode: op.mode, state: op.state, checked: op.checkedCount, working: op.workingCount, failed: op.failedCount, truncated: op.truncated },
      'Proxy distribute preview finished',
    );
  }

  function start({
    mode,
    operationId,
    checkFn,
    persistFn,
    parallel,
    deadlineMs,
    deps = {},
  } = {}) {
    const current = registry.current;
    if (current && current.state === 'running') {
      throw alreadyRunningError(current);
    }
    if (mode !== 'used' && mode !== 'all') {
      throw invalidDistributeInput('mode должен быть used или all');
    }
    if (operationId !== undefined && operationId !== null && !isValidOperationId(operationId)) {
      throw invalidDistributeInput('operation_id должен быть UUID');
    }
    const resolvedDeps = {
      proxyQueries: deps.proxyQueries || require('../db/queries').createProxyQueries(require('../db').getDatabase()),
      profileQueries: deps.profileQueries || require('../db/queries').createProfileQueries(require('../db').getDatabase()),
      db: deps.db || require('../db').getDatabase(),
      logger: deps.logger || logger,
    };
    const resolvedCheckFn = checkFn || createDefaultCheckFn();
    const resolvedPersistFn = persistFn || createDefaultPersistFn(resolvedDeps);
    const resolvedParallel = clampParallel(parallel);

    const sourceIds = mode === 'used'
      ? resolvedDeps.proxyQueries.getUsedIds()
      : resolvedDeps.proxyQueries.getAll().map((p) => p.id);
    const sourceRows = sourceIds
      .map((id) => resolvedDeps.proxyQueries.getById(id))
      .filter(Boolean);
    const profilesCount = resolvedDeps.profileQueries.getAll().length;

    const id = operationId || randomUUID();
    const now = nowFn();
    const op = {
      id,
      mode,
      state: 'running',
      stopped: false,
      truncated: false,
      checkedCount: 0,
      workingCount: 0,
      failedCount: 0,
      profilesCount,
      proxyCount: sourceRows.length,
      parallel: resolvedParallel,
      workingProxyIds: [],
      sourceRows,
      deadlineAt: now + (deadlineMs !== undefined ? deadlineMs : computeBudgetMs(sourceRows.length, resolvedParallel)),
      updatedAt: new Date(now).toISOString(),
    };
    registry.current = op;

    const runPromise = runOperation(op, {
      checkFn: resolvedCheckFn,
      persistFn: resolvedPersistFn,
      logger: resolvedDeps.logger,
    });
    // Фоновая операция не должна ронять процесс: неожиданная ошибка
    // финализируется тем, что успело провериться.
    op.done = runPromise.catch((err) => {
      resolvedDeps.logger.error({ operationId: op.id, error: err.message }, 'Proxy distribute preview crashed');
      op.state = op.stopped ? 'stopped' : 'completed';
      op.updatedAt = new Date(nowFn()).toISOString();
    });

    return {
      operation_id: op.id,
      mode: op.mode,
      profiles_count: op.profilesCount,
      proxy_count: op.proxyCount,
      parallel: op.parallel,
      state: op.state,
    };
  }

  function get(operationId) {
    const op = registry.current;
    if (!op || op.id !== operationId) return null;
    return op;
  }

  function getActive() {
    const op = registry.current;
    if (!op || op.state !== 'running') return null;
    return op;
  }

  function stop(operationId) {
    const op = registry.current;
    if (!op || op.id !== operationId) throw notFoundError();
    if (op.state === 'running') {
      op.stopped = true;
    }
    // Идемпотентно: повторный stop терминальной операции возвращает
    // тот же снимок.
    return serializeOperation(op);
  }

  // Чистая transaction-логика apply (порт legacy-цикла без сети):
  // subset-валидация, non-empty, цикл без повторов внутри цикла.
  function applyDistribution({ mode, working_proxy_ids }, deps = {}) {
    const proxyQueries = deps.proxyQueries || require('../db/queries').createProxyQueries(require('../db').getDatabase());
    const profileQueries = deps.profileQueries || require('../db/queries').createProfileQueries(require('../db').getDatabase());
    if (!Array.isArray(working_proxy_ids)) {
      throw invalidDistributeInput('working_proxy_ids должен быть массивом');
    }
    const sourceIds = mode === 'used'
      ? proxyQueries.getUsedIds()
      : proxyQueries.getAll().map((p) => p.id);
    const sourceSet = new Set(sourceIds);
    for (const id of working_proxy_ids) {
      if (!sourceSet.has(id)) {
        throw invalidDistributeInput('working_proxy_ids содержит прокси вне допустимого источника для выбранного режима');
      }
    }
    if (working_proxy_ids.length === 0) {
      throw invalidDistributeInput('Нет рабочих прокси для распределения');
    }
    const profiles = profileQueries.getAll();
    const assignments = [];
    let cycle = [];
    for (const profile of profiles) {
      if (cycle.length === 0) {
        cycle = [...working_proxy_ids];
      }
      const idx = Math.floor(Math.random() * cycle.length);
      const proxyId = cycle.splice(idx, 1)[0];
      assignments.push({ id: profile.id, proxy_id: proxyId });
    }
    if (assignments.length > 0) {
      profileQueries.updateProxyAssignments(assignments);
    }
    return { assigned_profiles: assignments.length, used_proxies: working_proxy_ids.length };
  }

  return { start, get, getActive, stop, applyDistribution, serializeOperation, registry };
}

module.exports = {
  createDistributeEngine,
  computeBudgetMs,
  clampParallel,
  isValidOperationId,
  DEFAULT_PARALLEL,
  MIN_PARALLEL,
  MAX_PARALLEL,
  serializeOperation,
  invalidDistributeInput,
  notFoundError,
  noDataError,
};
