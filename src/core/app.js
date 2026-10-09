const express = require('express');
const rateLimit = require('express-rate-limit');
const { authMiddleware } = require('../api/auth');
const { logger } = require('../logger');
const { ApiError } = require('../api/errors');

const profileInfoRouter = require('../api/profile-info');
const profilesRouter = require('../api/profiles');
// WMM-20260926-02: runtime-private proxy CRUD adapter. The legacy desktop
// router (src/api/proxies.js) is retained on disk for history/tests but is
// NOT mounted: it returns raw credentials and exposes check/import/
// distribute/rotation, which have no server contract in this slice.
const proxiesRouter = require('../api/proxies-runtime');
const cookiesRouter = require('../api/cookies');
const cookiesRuntimeRouter = require('../api/cookies-runtime');
const browserRouter = require('../api/browser');
const browserLifecycleRouter = require('../api/browser-lifecycle');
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
const { createAutomationRuntimeRouter } = require('../api/automation-runtime');
const { isLegacyAutomationEnabled } = require('./legacy-automation-flag');
const { legacyGoneStub } = require('./legacy-gone-stub');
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
// NOTE (WMM-20260921-01 boundary): the control-plane v1 API and its SQLite
// database MUST NOT exist inside a user runtime container. This file boots
// inside every user runtime (src/index.js), so it mounts only the legacy
// per-user Bearer-token API. The control plane runs from its own entry
// (scripts/webmm-control-plane.js) with a separate Express app and a
// separate database that is never mounted into a runtime.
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
// Narrow cookie adapter (WMM-20260928-02): the only Bearer-authenticated
// cookie surface used by the control plane gateway. The legacy /api/cookies
// router stays for in-runtime callers only and is never published via v1.
app.use('/api/cookies-runtime', cookiesRuntimeRouter);
app.use('/api/browser', browserRouter);
// Narrow durable lifecycle adapter (WMM-20260922-03): the only
// Bearer-authenticated browser surface used by the control plane gateway.
// The legacy /api/browser router stays for in-runtime callers only.
app.use('/api/browser-lifecycle', browserLifecycleRouter);
app.use('/api/extensions', extensionsRouter);
app.use('/api/logs', logsRouter);
app.use('/api/fingerprint', fingerprintRouter);
app.use('/api/internal', internalRouter);
app.use('/api/settings', settingsRouter);

// WMM-20261010-01 slice 1 (legacy automation freeze):
// Every legacy automation prefix lives behind WEBMM_LEGACY_AUTOMATION_ENABLED.
// Default (unset/'0'/'false') = freeze: the same paths answer 410 LEGACY_GONE
// through the tiny stub; no business logic, no mutation. Opt-in ('1'/'true')
// re-mounts the real routers for rollback without an image rebuild.
// settings.js gates its own legacy '/automation' shoulder (both GET and PUT);
// 'cloakbrowser-version' and 'api-token/regenerate' stay outside the flag.
// account-setup writes stAuto0 journals — the whole router is legacy.
const legacyEnabled = isLegacyAutomationEnabled();
if (legacyEnabled) {
  app.use('/api/account-setup', accountSetupRouter);
  app.use('/api/projects', createProjectsRouter());
  app.use('/api/matrix', createMatrixRouter());
  app.use('/api/runs', createRunsRouter());
  app.use('/api/internal/runs', createInternalRunsRouter());
  app.use('/api/schedules', createSchedulesRouter());
} else {
  for (const prefix of [
    '/api/account-setup',
    '/api/projects',
    '/api/matrix',
    '/api/runs',
    '/api/internal/runs',
    '/api/schedules',
  ]) {
    app.use(prefix, legacyGoneStub);
  }
}

app.use('/api/automation-runtime', createAutomationRuntimeRouter());

app.use((err, req, res, next) => {
  if (err instanceof ApiError) {
    return res.status(err.status).json(err.toJSON());
  }
  logger.error({ err: err.message, stack: err.stack }, 'Unhandled server error');
  res.status(500).json({ error: 'Внутренняя ошибка сервера', code: 'INTERNAL_ERROR' });
});

module.exports = { app, setupWebSocket };
