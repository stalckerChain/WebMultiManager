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
// WMM-20261207-03: narrow check/import adapter — the only Bearer-authenticated
// proxy check/import surface used by the control plane gateway. The legacy
// /api/proxies router stays unmounted (check/import/timezone there are 404).
const proxyOpsRouter = require('../api/proxy-ops');
// WMM-20261216-01: runtime metrics snapshot adapter (GET /api/internal/system/stats).
const systemStatsRouter = require('../api/system-stats').router;
const { createAutomationRuntimeRouter } = require('../api/automation-runtime');
const { setupWebSocket } = require('./websocket');

const app = express();

app.use(express.json({ limit: '1mb' }));

// WMM-20261016-01: health probes must not consume the limiter budget, so
// the skip list is an exact three-path set (legacy /health stays frozen).
const HEALTH_SKIP_PATHS = new Set(['/health', '/health/live', '/health/ready']);

const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 500,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Слишком много запросов', code: 'RATE_LIMIT' },
  skip: (req) => HEALTH_SKIP_PATHS.has(req.path),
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

// WMM-20261016-01 (health split): liveness — the process is up and serving.
// This handler must never touch the database: it is the probe that keeps
// working while the DB is closed or uninitialised. Grep gate: no db import.
app.get('/health/live', (req, res) => {
  res.json({ status: 'ok' });
});

// WMM-20261016-01: readiness — the process is up AND its database handle is
// open. Cheap by contract: a single prepared SELECT 1, no integrity/analyse,
// no scheduler state (separate slices). Failure mode is fail-closed with a
// 503 and a body free of stack traces, paths and versions.
// The db module is required lazily inside this handler only: /health/live
// above must stay structurally free of any database dependency.
app.get('/health/ready', (req, res) => {
  try {
    const { getDatabase } = require('../db');
    const db = getDatabase();
    db.prepare('SELECT 1').get();
    return res.json({ status: 'ok', checks: { database: 'ok' } });
  } catch {
    return res.status(503).json({ status: 'unavailable', checks: { database: 'error' } });
  }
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
app.use('/api/internal/proxy-ops', proxyOpsRouter);
// WMM-20261216-01: runtime-side metrics snapshot (TS §23.3) — one literal
// read-only op consumed by the CP system-status route via the gateway.
app.use('/api/internal/system', systemStatsRouter);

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
