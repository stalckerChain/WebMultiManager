const express = require('express');
const rateLimit = require('express-rate-limit');
const { authMiddleware } = require('../api/auth');
const { logger } = require('../logger');
const { ApiError } = require('../api/errors');

const profileInfoRouter = require('../api/profile-info');
const profilesRouter = require('../api/profiles');
const proxiesRouter = require('../api/proxies');
const cookiesRouter = require('../api/cookies');
const browserRouter = require('../api/browser');
const extensionsRouter = require('../api/extensions');
const logsRouter = require('../api/logs');
const fingerprintRouter = require('../api/fingerprint');
const { router: internalRouter } = require('../api/internal');
const settingsRouter = require('../api/settings');
const accountSetupRouter = require('../api/account-setup');
const { createProjectsRouter } = require('../api/projects');
const { createMatrixRouter } = require('../api/matrix');
const { createRunsRouter } = require('../api/runs');
const { createInternalRunsRouter } = require('../api/internal-runs');
const { createSchedulesRouter } = require('../api/schedules');
const { setupWebSocket } = require('./websocket');

const app = express();

app.use(express.json({ limit: '1mb' }));

const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 500,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Слишком много запросов', code: 'RATE_LIMIT' },
  skip: (req) => req.path === '/health',
});

app.use('/api/', apiLimiter);
// Control-plane v1 identity + my-runtime API (WMM-20260921-01): session
// cookie auth, mounted BEFORE the legacy Bearer authMiddleware so the two
// auth domains stay independent. No Docker parameters are accepted here.
try {
  const { createControlPlaneRouter } = require('../control-plane/routes');
  try {
    // Tables only; bootstrap-admin enforcement lives in the dedicated
    // control-plane entry (fails closed on empty DB there).
    require('../control-plane/db').initControlPlaneDb();
  } catch (err) {
    logger.warn({ err: err.message }, 'Control-plane DB unavailable');
  }
  app.use('/api/v1', createControlPlaneRouter());
} catch (err) {
  logger.warn({ err: err.message }, 'Control-plane v1 router unavailable');
}
// Публичный локальный endpoint (loopback-only) подключается до общего
// authMiddleware: он предназначен только для локального браузера MultiManager.
app.use('/profile-info', profileInfoRouter);
app.use(authMiddleware);

app.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

app.use('/api/profiles', profilesRouter);
app.use('/api/proxies', proxiesRouter);
app.use('/api/cookies', cookiesRouter);
app.use('/api/browser', browserRouter);
app.use('/api/extensions', extensionsRouter);
app.use('/api/logs', logsRouter);
app.use('/api/fingerprint', fingerprintRouter);
app.use('/api/internal', internalRouter);
app.use('/api/settings', settingsRouter);
app.use('/api/account-setup', accountSetupRouter);
app.use('/api/projects', createProjectsRouter());
app.use('/api/matrix', createMatrixRouter());
app.use('/api/runs', createRunsRouter());
app.use('/api/internal/runs', createInternalRunsRouter());
app.use('/api/schedules', createSchedulesRouter());

app.use((err, req, res, next) => {
  if (err instanceof ApiError) {
    return res.status(err.status).json(err.toJSON());
  }
  logger.error({ err: err.message, stack: err.stack }, 'Unhandled server error');
  res.status(500).json({ error: 'Внутренняя ошибка сервера', code: 'INTERNAL_ERROR' });
});

module.exports = { app, setupWebSocket };
