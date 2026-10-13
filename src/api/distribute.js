const express = require('express');
const { getDatabase } = require('../db');
const { createProxyQueries, createProfileQueries, createSystemConfigQueries } = require('../db/queries');
const { validate, distributePreviewSchema, distributeSchema } = require('./validate');
const { asyncHandler, notFound, badRequest } = require('./errors');
const { createDistributeEngine, clampParallel } = require('../services/proxy-distribute');
const { logger } = require('../logger');

// WMM-20261013-02: фоновая операция распределения прокси (порт MM P-1).
// Bearer глобальный (authMiddleware в src/core/app.js монтируется до этого
// роутера). Ответы и логи — только ids/счётчики; credentials и proxy-строки
// не проходят. operation_id при 409 едет топ-полем: GUI-интерсептор
// отбрасывает details (gui/src/renderer/api/client.js).
const engine = createDistributeEngine();

function readParallelSetting() {
  const db = getDatabase();
  const configQueries = createSystemConfigQueries(db);
  return clampParallel(configQueries.get('proxy_check_parallel'));
}

const router = express.Router();

// preview старт: 202 + параллелизм из настроек на момент старта.
router.post('/preview', validate(distributePreviewSchema), asyncHandler(async (req, res) => {
  const { mode } = req.body;
  const operationId = typeof req.body.operation_id === 'string' ? req.body.operation_id : undefined;
  const parallel = readParallelSetting();
  try {
    const started = engine.start({ mode, operationId, parallel });
    logger.info({ operationId: started.operation_id, mode, parallel, proxies: started.proxy_count }, '[INTERNAL] distribute preview started');
    return res.status(202).json(started);
  } catch (err) {
    if (err.code === 'ALREADY_RUNNING') {
      return res.status(409).json({ error: err.message, code: 'ALREADY_RUNNING', operation_id: err.operationId });
    }
    if (err.code === 'INVALID_DISTRIBUTE_INPUT') {
      throw badRequest(err.message);
    }
    throw err;
  }
}));

router.get('/preview/active', asyncHandler(async (req, res) => {
  const op = engine.getActive();
  if (!op) {
    const err = new Error('Активной операции распределения нет');
    err.code = 'NO_DATA';
    return res.status(404).json({ error: err.message, code: 'NO_DATA' });
  }
  return res.json(engine.serializeOperation(op));
}));

router.get('/preview/:operationId', asyncHandler(async (req, res) => {
  const op = engine.get(req.params.operationId);
  if (!op) throw notFound('Операция распределения');
  return res.json(engine.serializeOperation(op));
}));

router.post('/preview/:operationId/stop', asyncHandler(async (req, res) => {
  const op = engine.get(req.params.operationId);
  if (!op) throw notFound('Операция распределения');
  return res.json(engine.stop(req.params.operationId));
}));

router.post('/apply', validate(distributeSchema), asyncHandler(async (req, res) => {
  const db = getDatabase();
  const { mode, working_proxy_ids } = req.body;
  try {
    const result = engine.applyDistribution(
      { mode, working_proxy_ids },
      {
        proxyQueries: createProxyQueries(db),
        profileQueries: createProfileQueries(db),
        db,
      },
    );
    logger.info({ mode, assigned: result.assigned_profiles, used: result.used_proxies }, '[INTERNAL] distribute applied');
    return res.json(result);
  } catch (err) {
    if (err.code === 'INVALID_DISTRIBUTE_INPUT') throw badRequest(err.message);
    throw err;
  }
}));

module.exports = { router, engine, readParallelSetting };
