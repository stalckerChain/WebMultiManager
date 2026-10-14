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
const backupsRouter = require('../api/backups');
const distributeRouter = require('../api/distribute').router;
const { createAutomationRuntimeRouter } = require('../api/automation-runtime');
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
// WMM-20261014-06: runtime-internal backup export (Bearer, same internal
// mount boundary as the other runtime adapters). The user downloads their
// own backups through the control plane; this surface is never public.
app.use('/api/internal/backups', backupsRouter);
app.use('/api/settings', settingsRouter);
app.use('/api/internal/distribute', distributeRouter);

// WMM-20261010-04 slice 2: the legacy automation surface (account-setup,
// projects, matrix, runs, internal/runs, schedules routers + the 410 stub +
// the freeze env flag) was deleted. Legacy prefixes now fall through to
// the default Express 404. The live v1 surface is /api/automation-runtime below
// and the control-plane scheduler API.

// WMM-20261014-04: keep the router reference so the notify layer (Telegram
// «Стоп» callback) can cancel through the same live-executor holder — the
// router exposes getActiveExecutor (null until the first run materialises
// the executor). Wired to the notifier in bootstrap.js.
const automationRuntimeRouter = createAutomationRuntimeRouter();
app.use('/api/automation-runtime', automationRuntimeRouter);

app.use((err, req, res, next) => {
  if (err instanceof ApiError) {
    return res.status(err.status).json(err.toJSON());
  }
  logger.error({ err: err.message, stack: err.stack }, 'Unhandled server error');
  res.status(500).json({ error: 'Внутренняя ошибка сервера', code: 'INTERNAL_ERROR' });
});

module.exports = { app, setupWebSocket, automationRuntimeRouter };
