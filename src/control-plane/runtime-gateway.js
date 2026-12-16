'use strict';

/**
 * Restricted runtime gateway client (WMM-20260922-01 §4.3 + P1 alias fix).
 *
 * Per-user deterministic target: HTTP GET
 * http://runtime-<suffix>:3000/health through the current user's private
 * Docker network, where <suffix> is derived server-side only from the
 * validated session userId (see user-ids.runtimeAliasForUser). The user
 * still cannot supply hostname, port, path, userId, method or upstream
 * headers. No wildcard, generic proxy, redirect, arbitrary method/body
 * forwarding, upgrade or WebSocket support. Uses Node built-ins (`http`)
 * only. Response body is bounded to 16 KiB and only a successful JSON
 * object with `status === "ok"` is accepted.
 *
 * Why not the shared alias `runtime`: the singleton is attached to all
 * active user networks simultaneously (production requirement), and every
 * network would then contain the same alias. Docker DNS for such a shared
 * alias inside a multi-homed container returns a single ambiguous IP, so
 * user A could hit runtime B (per-user token mismatch → 503). Unique
 * per-user aliases keep simultaneous multi-user routing deterministic.
 */

const http = require('http');
const { assertValidRuntimeAlias } = require('./user-ids');

const RUNTIME_GATEWAY_PORT = 3000;
const RUNTIME_GATEWAY_PATH = '/health';
const RUNTIME_GATEWAY_TIMEOUT_MS = 5000;
const RUNTIME_GATEWAY_MAX_BYTES = 16 * 1024;

// Profile slice (WMM-20260922-02 §5.1): typed finite operation allowlist over
// the same private per-user channel. No wildcard, no caller-supplied URL,
// method beyond the literal map, header forwarding, redirect, upgrade or
// WebSocket support.
const RUNTIME_PROFILE_TIMEOUT_MS = 5000;
const RUNTIME_PROFILE_MAX_BODY_BYTES = 64 * 1024;
const RUNTIME_PROFILE_BATCH_MAX_BODY_BYTES = 1024 * 1024;
const RUNTIME_PROFILE_MAX_RESPONSE_BYTES = 256 * 1024;

// WMM-20261207-03: per-op бюджеты check/import (прецедент
// RUNTIME_BROWSER_START_TIMEOUT_MS). Check: rotate 10с + 3с sleep +
// check (http → socks5 fallback, до 20с) + timezone 5с + запас → 45с.
// Import — локальный парс без сети → 15с. Текст import до 100000 симв.
// + обёртка → отдельный body-limit 128 КиБ (не 64 КиБ CRUD).
const RUNTIME_PROXY_CHECK_TIMEOUT_MS = 45000;
const RUNTIME_PROXY_IMPORT_TIMEOUT_MS = 15000;
const RUNTIME_PROXY_IMPORT_MAX_BODY_BYTES = 128 * 1024;

function proxyTimeoutForOp(op) {
  if (op === 'checkProxy') return RUNTIME_PROXY_CHECK_TIMEOUT_MS;
  if (op === 'importProxies') return RUNTIME_PROXY_IMPORT_TIMEOUT_MS;
  return RUNTIME_PROFILE_TIMEOUT_MS;
}

// Literal runtime method+path map. profileId (UUID) is the only variable
// segment and is substituted only after validation in the router; the
// gateway re-validates the final path shape before connecting.
const RUNTIME_PROFILE_OPS = Object.freeze({
  listProfiles: Object.freeze({ method: 'GET', path: '/api/profiles' }),
  getProfile: Object.freeze({ method: 'GET', path: '/api/profiles/:profileId' }),
  createProfile: Object.freeze({ method: 'POST', path: '/api/profiles' }),
  batchCreate: Object.freeze({ method: 'POST', path: '/api/profiles/batch' }),
  updateProfile: Object.freeze({ method: 'PUT', path: '/api/profiles/:profileId' }),
  regenerate: Object.freeze({ method: 'POST', path: '/api/profiles/:profileId/regenerate' }),
  assignEmail: Object.freeze({ method: 'POST', path: '/api/profiles/:profileId/assign-email' }),
  deleteProfile: Object.freeze({ method: 'DELETE', path: '/api/profiles/:profileId' }),
  listProxies: Object.freeze({ method: 'GET', path: '/api/proxies' }),
  getProxy: Object.freeze({ method: 'GET', path: '/api/proxies/:proxyId' }),
  createProxy: Object.freeze({ method: 'POST', path: '/api/proxies' }),
  updateProxy: Object.freeze({ method: 'PUT', path: '/api/proxies/:proxyId' }),
  deleteProxy: Object.freeze({ method: 'DELETE', path: '/api/proxies/:proxyId' }),
  // WMM-20261207-03: check/import живут на отдельном internal-адаптере
  // (/api/internal/proxy-ops), а не на /api/proxies — legacy-контракт
  // «check/import недоступны» остаётся закрытым.
  checkProxy: Object.freeze({ method: 'POST', path: '/api/internal/proxy-ops/:proxyId/check' }),
  importProxies: Object.freeze({ method: 'POST', path: '/api/internal/proxy-ops/import' }),
  listExtensions: Object.freeze({ method: 'GET', path: '/api/extensions' }),
  uploadExtension: Object.freeze({ method: 'POST', path: '/api/extensions', binary: true }),
  updateExtension: Object.freeze({ method: 'PATCH', path: '/api/extensions/:extensionId' }),
  deleteExtension: Object.freeze({ method: 'DELETE', path: '/api/extensions/:extensionId' }),
});

const PROFILE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Manual browser lifecycle slice (WMM-20260922-03 §5): three literal
// operations onto the narrow runtime-internal adapter
// (/api/browser-lifecycle). Same private per-user channel, fixed headers,
// no query/redirect/upgrade/WebSocket. Start/Stop bodies are empty JSON
// objects bounded to 4 KiB.
//
// Bounded per-operation timeouts: the runtime start path awaits the full
// Xvfb -> CloakBrowser/CDP -> x11vnc -> websockify readiness chain
// synchronously (order of ~10s, bounded by the runtime start timeout), so
// Start carries a 45s bound in the same spirit as the provisioner's 45s
// Docker bound. Stop (bounded CDP close + TERM/KILL grace) carries 20s.
// Status is an instant DB/registry read at 5s. No operation waits
// indefinitely; Status deterministically reveals the final result.
const RUNTIME_BROWSER_TIMEOUT_MS = 5000;
const RUNTIME_BROWSER_START_TIMEOUT_MS = 45000;
const RUNTIME_BROWSER_STOP_TIMEOUT_MS = 20000;
const RUNTIME_BROWSER_MAX_BODY_BYTES = 4 * 1024;

const RUNTIME_BROWSER_OPS = Object.freeze({
  browserStart: Object.freeze({ method: 'POST', path: '/api/browser-lifecycle/:profileId/start' }),
  browserStop: Object.freeze({ method: 'POST', path: '/api/browser-lifecycle/:profileId/stop' }),
  browserStatus: Object.freeze({ method: 'GET', path: '/api/browser-lifecycle/:profileId/status' }),
});

function isAllowedBrowserPath(path) {
  const m = String(path || '').match(/^\/api\/browser-lifecycle\/([^/]+)\/(start|stop|status)$/);
  if (!m) return false;
  return PROFILE_ID_RE.test(m[1]);
}

function isAllowedBrowserMethod(method, path) {
  const m = String(path || '').match(/^\/api\/browser-lifecycle\/[^/]+\/(start|stop|status)$/);
  if (!m) return false;
  const op = m[1];
  const up = String(method || '').toUpperCase();
  if (op === 'status') return up === 'GET';
  return up === 'POST';
}

// Cookie slice (WMM-20260928-02 §5): five literal operations onto the narrow
// runtime-internal cookie adapter (/api/cookies-runtime). Same private
// per-user channel, fixed headers, no query/redirect/upgrade/WebSocket.
// Import bodies are bounded JSON objects ({ format, content } up to 500 KiB
// of content plus envelope); all other ops carry no body. The netscape
// export op resolves text/plain instead of JSON.
const RUNTIME_COOKIE_TIMEOUT_MS = 5000;
const RUNTIME_COOKIE_IMPORT_TIMEOUT_MS = 10000;
const RUNTIME_COOKIE_EXPORT_TIMEOUT_MS = 15000;
const RUNTIME_COOKIE_MAX_BODY_BYTES = 513 * 1024;
const RUNTIME_COOKIE_MAX_RESPONSE_BYTES = 1024 * 1024;

const RUNTIME_COOKIE_OPS = Object.freeze({
  listCookies: Object.freeze({ method: 'GET', path: '/api/cookies-runtime/:profileId' }),
  importCookies: Object.freeze({ method: 'POST', path: '/api/cookies-runtime/:profileId/import' }),
  exportCookiesJson: Object.freeze({ method: 'GET', path: '/api/cookies-runtime/:profileId/export/json' }),
  exportCookiesNetscape: Object.freeze({ method: 'GET', path: '/api/cookies-runtime/:profileId/export/netscape', text: true }),
  clearCookies: Object.freeze({ method: 'DELETE', path: '/api/cookies-runtime/:profileId' }),
});

// Trusted automation v1 is another finite private adapter, not a generic
// runtime proxy. Run IDs are opaque UUIDs selected by the runtime on create.
const RUNTIME_AUTOMATION_OPS = Object.freeze({
  createRun: Object.freeze({ method: 'POST', path: '/api/automation-runtime/runs' }),
  countActiveRuns: Object.freeze({ method: 'GET', path: '/api/automation-runtime/runs/active' }),
  getRun: Object.freeze({ method: 'GET', path: '/api/automation-runtime/runs/:runId' }),
  cancelRun: Object.freeze({ method: 'POST', path: '/api/automation-runtime/runs/:runId/cancel' }),
  retryRun: Object.freeze({ method: 'POST', path: '/api/automation-runtime/runs/:runId/retry' }),
  getRunLog: Object.freeze({ method: 'GET', path: '/api/automation-runtime/runs/:runId/log', text: true }),
  // WMM-20261212-01: runs-history page; pagination is path-encoded so the
  // gateway channel stays query-free (docs/API.md invariant).
  listRuns: Object.freeze({ method: 'GET', path: '/api/automation-runtime/runs/list/:limit/:offset' }),
});

// WMM-20261007-01: scheduler v1 read/write proxy over the same private
// channel. Fixed ops only; schedule/occurrence ids are validated UUIDs
// substituted server-side; bodies are bounded JSON (no paths/hosts/ports).
const RUNTIME_SCHEDULER_MAX_BODY_BYTES = 8 * 1024;
const RUNTIME_SCHEDULER_OPS = Object.freeze({
  listSchedules: Object.freeze({ method: 'GET', path: '/api/automation-runtime/schedules' }),
  createSchedule: Object.freeze({ method: 'POST', path: '/api/automation-runtime/schedules' }),
  getSchedule: Object.freeze({ method: 'GET', path: '/api/automation-runtime/schedules/:scheduleId' }),
  patchSchedule: Object.freeze({ method: 'PATCH', path: '/api/automation-runtime/schedules/:scheduleId' }),
  deleteSchedule: Object.freeze({ method: 'DELETE', path: '/api/automation-runtime/schedules/:scheduleId' }),
  listOccurrences: Object.freeze({ method: 'GET', path: '/api/automation-runtime/schedules/:scheduleId/occurrences' }),
  runNow: Object.freeze({ method: 'POST', path: '/api/automation-runtime/schedules/:scheduleId/run-now' }),
  cancelOccurrence: Object.freeze({ method: 'POST', path: '/api/automation-runtime/occurrences/:occurrenceId/cancel' }),
});

const RUN_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OP_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function cookieTimeoutForOp(op) {
  if (op === 'importCookies') return RUNTIME_COOKIE_IMPORT_TIMEOUT_MS;
  if (op === 'exportCookiesJson' || op === 'exportCookiesNetscape') return RUNTIME_COOKIE_EXPORT_TIMEOUT_MS;
  return RUNTIME_COOKIE_TIMEOUT_MS;
}

function isAllowedCookiePath(path) {
  const m = String(path || '').match(/^\/api\/cookies-runtime\/([^/]+)(\/(import|export\/json|export\/netscape))?$/);
  if (!m) return false;
  if (!PROFILE_ID_RE.test(m[1])) return false;
  if (m[2] && m[3] !== 'import' && m[3] !== 'export/json' && m[3] !== 'export/netscape') return false;
  return true;
}

function isAllowedCookieMethod(method, path) {
  const m = String(path || '').match(/^\/api\/cookies-runtime\/[^/]+(\/.*)?$/);
  if (!m) return false;
  const suffix = m[1] || '';
  const up = String(method || '').toUpperCase();
  if (suffix === '') return up === 'GET' || up === 'DELETE';
  if (suffix === '/import') return up === 'POST';
  if (suffix === '/export/json' || suffix === '/export/netscape') return up === 'GET';
  return false;
}

function gatewayUnavailable(reason) {
  const err = new Error(reason || 'Runtime service is unavailable');
  err.code = 'RUNTIME_UNAVAILABLE';
  return err;
}

function gatewayUpstreamError(status, body) {
  const err = new Error(`Runtime upstream status ${status}`);
  err.code = 'RUNTIME_UPSTREAM';
  err.upstreamStatus = status;
  err.upstreamBody = body;
  return err;
}

const PROXY_ID_RE = /^[1-9][0-9]*$/;

function isCanonicalGatewayProxyId(value) {
  if (!PROXY_ID_RE.test(String(value))) return false;
  const n = Number(value);
  return Number.isSafeInteger(n) && n <= 2147483647;
}

function isAllowedRuntimePath(path) {
  if (/^\/api\/automation-runtime\/runs\/[0-9a-f-]{36}(?:\/cancel|\/log)?$/i.test(path)
    || path === '/api/automation-runtime/runs'
    || path === '/api/automation-runtime/runs/active') return true;
  // WMM-20261212-01: runs-history page — bounded digit segments only; the
  // caller substitutes validated integers, so no leading zeros or overflow
  // can ever be built here.
  if (/^\/api\/automation-runtime\/runs\/list\/\d{1,4}\/\d{1,6}$/.test(path)) return true;
  if (path === '/api/automation-runtime/schedules') return true;
  if (/^\/api\/automation-runtime\/schedules\/[0-9a-f-]{36}(\/occurrences|\/run-now)?$/i.test(path)) return true;
  if (/^\/api\/automation-runtime\/occurrences\/[0-9a-f-]{36}\/cancel$/i.test(path)) return true;
  if (path === '/api/profiles' || path === '/api/profiles/batch'
    || path === '/api/proxies' || path === '/api/extensions') {
    return true;
  }
  // WMM-20260926-02: literal proxy detail paths with a canonical positive
  // integer only. Signs, decimals, zero, overflow and path tricks are not
  // allowlisted here; the router rejects them before any runtime contact.
  const px = String(path || '').match(/^\/api\/proxies\/([^/]+)$/);
  if (px) return isCanonicalGatewayProxyId(px[1]);
  // WMM-20261207-03: check/import на отдельном internal-адаптере. import —
  // литеральный путь; check — только канонический положительный integer.
  if (path === '/api/internal/proxy-ops/import') return true;
  const po = String(path || '').match(/^\/api\/internal\/proxy-ops\/([^/]+)\/check$/);
  if (po) return isCanonicalGatewayProxyId(po[1]);
  if (/^\/api\/extensions\/(?:[0-9a-f-]{36}|[A-Za-z0-9_-]{1,128})$/i.test(path)) return true;
  const m = path.match(/^\/api\/profiles\/([^/]+)(\/(regenerate|assign-email))?$/);
  if (!m) return false;
  if (!PROFILE_ID_RE.test(m[1])) return false;
  if (m[2] && m[3] !== 'regenerate' && m[3] !== 'assign-email') return false;
  return true;
}

function isAllowedRuntimeMethod(method, path) {
  const m = String(method || '').toUpperCase();
  if (path === '/api/profiles') return m === 'GET' || m === 'POST';
  if (path === '/api/profiles/batch') return m === 'POST';
  if (path === '/api/proxies') return m === 'GET' || m === 'POST';
  if (path === '/api/extensions') return m === 'GET' || m === 'POST';
  if (path === '/api/automation-runtime/runs') return m === 'POST';
  if (/^\/api\/automation-runtime\/runs\/[0-9a-f-]{36}$/i.test(path)) return m === 'GET';
  if (/^\/api\/automation-runtime\/runs\/[0-9a-f-]{36}\/cancel$/i.test(path)) return m === 'POST';
  if (/^\/api\/automation-runtime\/runs\/[0-9a-f-]{36}\/log$/i.test(path)) return m === 'GET';
  if (path === '/api/automation-runtime/schedules') return m === 'GET' || m === 'POST';
  if (path === '/api/automation-runtime/runs/active') return m === 'GET';
  if (/^\/api\/automation-runtime\/runs\/list\/\d{1,4}\/\d{1,6}$/.test(path)) return m === 'GET';
  if (/^\/api\/automation-runtime\/schedules\/[0-9a-f-]{36}$/i.test(path)) return m === 'GET' || m === 'PATCH' || m === 'DELETE';
  if (/^\/api\/automation-runtime\/schedules\/[0-9a-f-]{36}\/occurrences$/i.test(path)) return m === 'GET';
  if (/^\/api\/automation-runtime\/schedules\/[0-9a-f-]{36}\/run-now$/i.test(path)) return m === 'POST';
  if (/^\/api\/automation-runtime\/occurrences\/[0-9a-f-]{36}\/cancel$/i.test(path)) return m === 'POST';
  if (/^\/api\/extensions\/[^/]+$/.test(String(path || ''))) return m === 'PATCH' || m === 'DELETE';
  if (/^\/api\/proxies\/[^/]+$/.test(String(path || ''))) {
    return m === 'GET' || m === 'PUT' || m === 'DELETE';
  }
  // WMM-20261207-03: обе операции proxy-ops — только POST.
  if (path === '/api/internal/proxy-ops/import') return m === 'POST';
  if (/^\/api\/internal\/proxy-ops\/[^/]+\/check$/.test(String(path || ''))) return m === 'POST';
  const pm = path.match(/^\/api\/profiles\/[^/]+(\/([^/]+))?$/);
  if (!pm) return false;
  const suffix = pm[2] || '';
  if (!suffix) return m === 'GET' || m === 'PUT' || m === 'DELETE';
  if (suffix === 'regenerate' || suffix === 'assign-email') return m === 'POST';
  return false;
}

// WMM-20261013-02: distribute slice — пять литеральных операций фоновой
// операции распределения прокси (runtime src/api/distribute.js на
// /api/internal/distribute). Операция стартует 202 и живёт в памяти
// процесса: poll/stop укладываются в короткий таймаут; start тоже мгно-
// венный. apply синхронный — короткий таймаут. operationId — строго
// UUID, валидируется до контакта; body'ы — bounded JSON (mode / ids).
const RUNTIME_DISTRIBUTE_OPS = Object.freeze({
  distributePreviewStart: Object.freeze({ method: 'POST', path: '/api/internal/distribute/preview' }),
  distributePreviewActive: Object.freeze({ method: 'GET', path: '/api/internal/distribute/preview/active' }),
  distributePreviewStatus: Object.freeze({ method: 'GET', path: '/api/internal/distribute/preview/:operationId' }),
  distributePreviewStop: Object.freeze({ method: 'POST', path: '/api/internal/distribute/preview/:operationId/stop' }),
  distributeApply: Object.freeze({ method: 'POST', path: '/api/internal/distribute/apply' }),
});

// WMM-20261216-01: system-stats slice — ONE literal read-only operation
// onto the runtime-internal stats adapter (src/api/system-stats.js). No
// params, no body, no query; response bounded to 16 KiB (same cap as
// /health). The snapshot itself is numbers-only; the serializer on the CP
// side re-validates the shape before it leaves the control plane.
const RUNTIME_SYSTEM_STATS_PATH = '/api/internal/system/stats';
const RUNTIME_SYSTEM_TIMEOUT_MS = 5000;
const RUNTIME_SYSTEM_MAX_RESPONSE_BYTES = 16 * 1024;

const RUNTIME_SYSTEM_OPS = Object.freeze({
  systemStats: Object.freeze({ method: 'GET', path: RUNTIME_SYSTEM_STATS_PATH }),
});

function isAllowedSystemPath(p) {
  return p === RUNTIME_SYSTEM_STATS_PATH;
}

function isAllowedSystemMethod(method, p) {
  return p === RUNTIME_SYSTEM_STATS_PATH && String(method || '').toUpperCase() === 'GET';
}

/**
 * Typed runtime request for the system-stats slice. Single literal op;
 * fixed headers only (Authorization/Accept/Connection). Resolves
 * { status, body } with the parsed snapshot; rejects RUNTIME_UNAVAILABLE
 * on DNS/connect/timeout/malformed/oversized and RUNTIME_UPSTREAM on
 * non-2xx. Body shape is NOT interpreted here — the CP serializer owns it.
 */
function requestSystemStats({
  bearerToken,
  host,
  timeoutMs = RUNTIME_SYSTEM_TIMEOUT_MS,
  requestFn,
} = {}) {
  if (!bearerToken || typeof bearerToken !== 'string') {
    return Promise.reject(gatewayUnavailable('missing credential'));
  }
  try {
    assertValidRuntimeAlias(host);
  } catch {
    return Promise.reject(gatewayUnavailable('invalid target'));
  }
  const def = RUNTIME_SYSTEM_OPS.systemStats;
  if (!isAllowedSystemPath(def.path) || !isAllowedSystemMethod(def.method, def.path)) {
    return Promise.reject(gatewayUnavailable('forbidden target'));
  }
  if (typeof requestFn === 'function') {
    return requestFn({ bearerToken, host, op: 'systemStats', method: def.method, path: def.path }).then(
      (res) => {
        const normalized = normalizeUpstreamResult(res, RUNTIME_SYSTEM_MAX_RESPONSE_BYTES);
        // Массив вместо объекта-снимка — мусор: не ретранслируем наружу.
        if (normalized.body && Array.isArray(normalized.body)) {
          throw gatewayUnavailable('malformed upstream');
        }
        return normalized;
      },
      () => { throw gatewayUnavailable('upstream failed'); },
    );
  }
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host,
        port: RUNTIME_GATEWAY_PORT,
        path: def.path,
        method: def.method,
        headers: { Authorization: `Bearer ${bearerToken}`, Accept: 'application/json', Connection: 'close' },
        timeout: timeoutMs,
        // No socket reuse: re-resolve the per-user alias per call (same
        // rationale as fetchRuntimeHealth).
        agent: false,
      },
      (res) => {
        const chunks = [];
        let total = 0;
        let oversized = false;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > RUNTIME_SYSTEM_MAX_RESPONSE_BYTES) {
            oversized = true;
            try { req.destroy(); } catch { /* ignore */ }
            try { res.destroy(); } catch { /* ignore */ }
          } else {
            chunks.push(chunk);
          }
        });
        res.on('end', () => {
          if (oversized) {
            reject(gatewayUnavailable('oversized upstream'));
            return;
          }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(gatewayUnavailable(`upstream status ${res.statusCode}`));
            return;
          }
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text.length === 0 ? null : JSON.parse(text);
          } catch {
            reject(gatewayUnavailable('malformed upstream'));
            return;
          }
          if (json && typeof json === 'object' && !Array.isArray(json)) {
            resolve({ status: res.statusCode, body: json });
          } else {
            reject(gatewayUnavailable('malformed upstream'));
          }
        });
      },
    );
    req.on('timeout', () => {
      try { req.destroy(); } catch { /* ignore */ }
      reject(gatewayUnavailable('upstream timeout'));
    });
    req.on('error', () => reject(gatewayUnavailable('upstream connection failed')));
    req.setTimeout(timeoutMs);
    req.end();
  });
}

// WMM-20261216-02: log-retention slice (TS §23.4) — три литеральные
// операции на runtime-internal settings-роуты (src/api/settings.js). Ни
// wildcard, ни параметров извне: путь/метод фиксированы в op-таблице,
// тело — только у PUT (оба retention-параметра), POST пустой. Таймаут
// 5s на чтение/запись и 30s на ручной запуск очистки (может удалить
// гигабайты). Никаких браузерных cookies/CSRF/Host — только фиксированные
// заголовки.
const RUNTIME_RETENTION_PATH = '/api/settings/retention';
const RUNTIME_RETENTION_RUN_PATH = '/api/settings/retention/run';
const RUNTIME_RETENTION_TIMEOUT_MS = 5000;
const RUNTIME_RETENTION_RUN_TIMEOUT_MS = 30000;
const RUNTIME_RETENTION_MAX_RESPONSE_BYTES = 16 * 1024;

const RUNTIME_RETENTION_OPS = Object.freeze({
  getLogRetention: Object.freeze({ method: 'GET', path: RUNTIME_RETENTION_PATH, timeoutMs: RUNTIME_RETENTION_TIMEOUT_MS }),
  updateLogRetention: Object.freeze({ method: 'PUT', path: RUNTIME_RETENTION_PATH, timeoutMs: RUNTIME_RETENTION_TIMEOUT_MS }),
  runLogCleanup: Object.freeze({ method: 'POST', path: RUNTIME_RETENTION_RUN_PATH, timeoutMs: RUNTIME_RETENTION_RUN_TIMEOUT_MS }),
});

function isAllowedRetentionPath(p) {
  return p === RUNTIME_RETENTION_PATH || p === RUNTIME_RETENTION_RUN_PATH;
}

function isAllowedRetentionMethod(method, p) {
  const up = String(method || '').toUpperCase();
  if (p === RUNTIME_RETENTION_PATH) return up === 'GET' || up === 'PUT';
  if (p === RUNTIME_RETENTION_RUN_PATH) return up === 'POST';
  return false;
}

/**
 * Typed runtime request for the log-retention slice. Resolves
 * { status, body }; rejects RUNTIME_UNAVAILABLE on DNS/connect/timeout/
 * malformed/oversized and RUNTIME_UPSTREAM (status + parsed body — так CP
 * видит 409 CLEANUP_IN_PROGRESS) на non-2xx. Body shape НЕ интерпретируется
 * здесь — валидация и сериализация на runtime-роуте и CP-роуте.
 */
function requestRetentionRuntime({
  bearerToken,
  host,
  op,
  body,
  timeoutMs,
  responseLimit = RUNTIME_RETENTION_MAX_RESPONSE_BYTES,
  requestFn,
} = {}) {
  const def = RUNTIME_RETENTION_OPS[op];
  if (!def) {
    return Promise.reject(gatewayUnavailable('unknown op'));
  }
  if (!bearerToken || typeof bearerToken !== 'string') {
    return Promise.reject(gatewayUnavailable('missing credential'));
  }
  try {
    assertValidRuntimeAlias(host);
  } catch {
    return Promise.reject(gatewayUnavailable('invalid target'));
  }
  if (!isAllowedRetentionPath(def.path) || !isAllowedRetentionMethod(def.method, def.path)) {
    return Promise.reject(gatewayUnavailable('forbidden target'));
  }
  const hasBody = body !== undefined && body !== null;
  // Правило тела (FR8): GET — без тела; PUT — объект-параметры; POST run —
  // только пустое тело {}.
  const emptyObject = hasBody && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length === 0;
  let bodyAllowed = false;
  if (def.method === 'GET') bodyAllowed = !hasBody;
  else if (def.method === 'PUT') bodyAllowed = hasBody && typeof body === 'object' && !Array.isArray(body);
  else if (def.method === 'POST') bodyAllowed = !hasBody || emptyObject;
  if (!bodyAllowed) {
    return Promise.reject(gatewayUnavailable('body not allowed'));
  }
  const payload = hasBody && def.method === 'PUT' ? Buffer.from(JSON.stringify(body), 'utf8') : null;
  const effectiveTimeout = timeoutMs || def.timeoutMs;

  if (typeof requestFn === 'function') {
    return requestFn({ bearerToken, host, op, method: def.method, path: def.path, body: hasBody ? body : undefined }).then(
      (res) => {
        const normalized = normalizeUpstreamResult(res, responseLimit);
        // Массив вместо объекта-DTO — мусор: не ретранслируем наружу.
        if (normalized.body && Array.isArray(normalized.body)) {
          throw gatewayUnavailable('malformed upstream');
        }
        return normalized;
      },
      () => { throw gatewayUnavailable('upstream failed'); },
    );
  }
  return new Promise((resolve, reject) => {
    const headers = {
      Authorization: `Bearer ${bearerToken}`,
      Accept: 'application/json',
      Connection: 'close',
    };
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = payload.length;
    }
    const req = http.request(
      {
        host,
        port: RUNTIME_GATEWAY_PORT,
        path: def.path,
        method: def.method,
        headers,
        timeout: effectiveTimeout,
        agent: false,
      },
      (res) => {
        const chunks = [];
        let total = 0;
        let oversized = false;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > responseLimit) {
            oversized = true;
            try { req.destroy(); } catch { /* ignore */ }
            try { res.destroy(); } catch { /* ignore */ }
          } else {
            chunks.push(chunk);
          }
        });
        res.on('end', () => {
          if (oversized) {
            reject(gatewayUnavailable('oversized upstream'));
            return;
          }
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          let parsed = true;
          try {
            json = text.length === 0 ? null : JSON.parse(text);
          } catch {
            parsed = false;
          }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            if (!parsed) {
              reject(gatewayUnavailable('malformed upstream'));
              return;
            }
            reject(gatewayUpstreamError(res.statusCode, json));
            return;
          }
          if (!parsed) {
            reject(gatewayUnavailable('malformed upstream'));
            return;
          }
          // Массив вместо объекта-DTO — мусор: не ретранслируем наружу.
          if (json !== null && (typeof json !== 'object' || Array.isArray(json))) {
            reject(gatewayUnavailable('malformed upstream'));
            return;
          }
          resolve({ status: res.statusCode, body: json });
        });
      },
    );
    req.on('timeout', () => {
      try { req.destroy(); } catch { /* ignore */ }
      reject(gatewayUnavailable('upstream timeout'));
    });
    req.on('error', () => reject(gatewayUnavailable('upstream connection failed')));
    req.setTimeout(effectiveTimeout);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

const DISTRIBUTE_OP_TIMEOUT_MS = 5000;
const DISTRIBUTE_OP_START_TIMEOUT_MS = 15000;
const DISTRIBUTE_OP_APPLY_TIMEOUT_MS = 15000;
const DISTRIBUTE_OP_MAX_BODY_BYTES = 64 * 1024;

function isAllowedDistributePath(path) {
  return (
    path === '/api/internal/distribute/preview'
    || path === '/api/internal/distribute/preview/active'
    || path === '/api/internal/distribute/apply'
    || /^\/api\/internal\/distribute\/preview\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(path)
    || /^\/api\/internal\/distribute\/preview\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/stop$/i.test(path)
  );
}

function isAllowedDistributeMethod(method, path) {
  const m = String(method || '').toUpperCase();
  if (path === '/api/internal/distribute/preview' || path === '/api/internal/distribute/apply') return m === 'POST';
  if (path === '/api/internal/distribute/preview/active') return m === 'GET';
  if (/\/stop$/.test(path)) return m === 'POST';
  return m === 'GET';
}

/**
 * Typed runtime request for the distribute slice (WMM-20261013-02).
 * Op from RUNTIME_DISTRIBUTE_OPS; operationId — строгий UUID, подставля-
 * ется server-side. Bodies: bounded JSON (preview {mode} / apply
 * {mode, working_proxy_ids}); stop/active без тела. Фиксированные заго-
 * ловки, без query/redirect/upgrade/WebSocket. Результат нормализуется
 * через normalizeUpstreamResult (202 проходит как 2xx).
 */
function requestDistributeRuntime({
  bearerToken,
  host,
  op,
  operationId,
  body,
  timeoutMs,
  responseLimit = RUNTIME_PROFILE_MAX_RESPONSE_BYTES,
  requestFn,
} = {}) {
  if (!bearerToken || typeof bearerToken !== 'string') {
    return Promise.reject(gatewayUnavailable('missing credential'));
  }
  try {
    assertValidRuntimeAlias(host);
  } catch {
    return Promise.reject(gatewayUnavailable('invalid target'));
  }
  const def = RUNTIME_DISTRIBUTE_OPS[op];
  if (!def) return Promise.reject(gatewayUnavailable('unknown operation'));
  let path = def.path;
  if (path.includes(':operationId')) {
    if (typeof operationId !== 'string' || !OP_UUID_RE.test(operationId)) {
      return Promise.reject(gatewayUnavailable('invalid operation id'));
    }
    path = path.replace(':operationId', encodeURIComponent(operationId.toLowerCase()));
  } else if (operationId !== undefined) {
    return Promise.reject(gatewayUnavailable('unexpected operation id'));
  }
  if (!isAllowedDistributePath(path) || !isAllowedDistributeMethod(def.method, path)) {
    return Promise.reject(gatewayUnavailable('forbidden target'));
  }
  const effectiveTimeout = timeoutMs !== undefined
    ? timeoutMs
    : (op === 'distributePreviewStart' || op === 'distributeApply'
      ? DISTRIBUTE_OP_START_TIMEOUT_MS
      : DISTRIBUTE_OP_TIMEOUT_MS);
  let payload = null;
  if (op === 'distributePreviewStop' || op === 'distributePreviewActive') {
    if (body !== undefined && body !== null) {
      return Promise.reject(gatewayUnavailable('unexpected body'));
    }
  } else {
    const effective = body === undefined || body === null ? {} : body;
    if (typeof effective !== 'object' || Array.isArray(effective)) {
      return Promise.reject(gatewayUnavailable('invalid body'));
    }
    try {
      payload = JSON.stringify(effective);
    } catch {
      return Promise.reject(gatewayUnavailable('unserializable body'));
    }
    if (Buffer.byteLength(payload, 'utf8') > DISTRIBUTE_OP_MAX_BODY_BYTES) {
      return Promise.reject(gatewayUnavailable('body too large'));
    }
  }
  if (typeof requestFn === 'function') {
    return requestFn({ bearerToken, host, op, operationId, method: def.method, path, body: payload ? JSON.parse(payload) : undefined }).then(
      (res) => normalizeUpstreamResult(res, responseLimit),
      () => { throw gatewayUpstreamError(503, null); },
    );
  }
  return new Promise((resolve, reject) => {
    const headers = {
      Authorization: `Bearer ${bearerToken}`,
      Accept: 'application/json',
      Connection: 'close',
    };
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload, 'utf8');
    }
    const req = http.request(
      {
        host,
        port: RUNTIME_GATEWAY_PORT,
        path,
        method: def.method,
        headers,
        timeout: effectiveTimeout,
        agent: false,
      },
      (res) => {
        const chunks = [];
        let total = 0;
        let oversized = false;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > responseLimit) {
            oversized = true;
            try { req.destroy(); } catch { /* ignore */ }
            try { res.destroy(); } catch { /* ignore */ }
          } else {
            chunks.push(chunk);
          }
        });
        res.on('end', () => {
          if (oversized) {
            reject(gatewayUnavailable('oversized upstream'));
            return;
          }
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          let parsed = true;
          try {
            json = text.length === 0 ? null : JSON.parse(text);
          } catch {
            parsed = false;
          }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            if (!parsed) {
              reject(gatewayUnavailable('malformed upstream'));
              return;
            }
            reject(gatewayUpstreamError(res.statusCode, json));
            return;
          }
          if (!parsed) {
            reject(gatewayUnavailable('malformed upstream'));
            return;
          }
          resolve({ status: res.statusCode, body: json });
        });
      },
    );
    req.on('timeout', () => {
      try { req.destroy(); } catch { /* ignore */ }
      reject(gatewayUnavailable('upstream timeout'));
    });
    req.on('error', () => reject(gatewayUnavailable('upstream connection failed')));
    req.setTimeout(effectiveTimeout);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function fetchRuntimeHealth({ bearerToken, host, timeoutMs = RUNTIME_GATEWAY_TIMEOUT_MS, requestFn } = {}) {
  if (!bearerToken || typeof bearerToken !== 'string') {
    return Promise.reject(gatewayUnavailable('missing credential'));
  }
  try {
    assertValidRuntimeAlias(host);
  } catch {
    return Promise.reject(gatewayUnavailable('invalid target'));
  }
  if (typeof requestFn === 'function') {
    return requestFn({ bearerToken, host, timeoutMs }).then(
      (body) => {
        if (body && typeof body === 'object' && !Array.isArray(body) && body.status === 'ok') {
          return { status: 'ok' };
        }
        throw gatewayUnavailable('malformed upstream');
      },
      () => { throw gatewayUnavailable('upstream failed'); },
    );
  }
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host,
        port: RUNTIME_GATEWAY_PORT,
        path: RUNTIME_GATEWAY_PATH,
        method: 'GET',
        headers: { Authorization: `Bearer ${bearerToken}`, Accept: 'application/json', Connection: 'close' },
        timeout: timeoutMs,
        // No socket reuse: each gateway call re-resolves the per-user alias
        // via Docker embedded DNS instead of pinning a previous socket.
        agent: false,
      },
      (res) => {
        const chunks = [];
        let total = 0;
        let oversized = false;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > RUNTIME_GATEWAY_MAX_BYTES) {
            oversized = true;
            try { req.destroy(); } catch { /* ignore */ }
            try { res.destroy(); } catch { /* ignore */ }
          } else {
            chunks.push(chunk);
          }
        });
        res.on('end', () => {
          if (oversized) {
            reject(gatewayUnavailable('oversized upstream'));
            return;
          }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(gatewayUnavailable(`upstream status ${res.statusCode}`));
            return;
          }
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            reject(gatewayUnavailable('malformed upstream'));
            return;
          }
          if (json && typeof json === 'object' && !Array.isArray(json) && json.status === 'ok') {
            resolve({ status: 'ok' });
          } else {
            reject(gatewayUnavailable('malformed upstream'));
          }
        });
      },
    );
    req.on('timeout', () => {
      try { req.destroy(); } catch { /* ignore */ }
      reject(gatewayUnavailable('upstream timeout'));
    });
    req.on('error', () => reject(gatewayUnavailable('upstream connection failed')));
    req.setTimeout(timeoutMs);
    req.end();
  });
}

/**
 * Typed runtime request for the profile slice. The router selects `op` from
 * RUNTIME_PROFILE_OPS and substitutes a validated UUID profileId; nothing
 * else influences method/path/host. Fixed headers only
 * (Authorization/Accept/Content-Type/Connection); browser cookies, CSRF,
 * Host, X-Forwarded-* and arbitrary headers are never forwarded.
 *
 * Resolves to { status, body } for 2xx JSON responses (body bounded to
 * responseLimit, default 256 KiB). Rejects with RUNTIME_UNAVAILABLE on
 * DNS/connect/timeout/malformed/oversized, or with RUNTIME_UPSTREAM (status
 * + parsed body attached, never relayed verbatim) on non-2xx.
 */
function requestRuntime({
  bearerToken,
  host,
  op,
  profileId,
  proxyId,
  extensionId,
  runId,
  scheduleId,
  occurrenceId,
  limit,
  offset,
  body,
  timeoutMs,
  responseLimit = RUNTIME_PROFILE_MAX_RESPONSE_BYTES,
  requestFn,
} = {}) {
  if (!bearerToken || typeof bearerToken !== 'string') {
    return Promise.reject(gatewayUnavailable('missing credential'));
  }
  try {
    assertValidRuntimeAlias(host);
  } catch {
    return Promise.reject(gatewayUnavailable('invalid target'));
  }
  const def = RUNTIME_PROFILE_OPS[op] || RUNTIME_AUTOMATION_OPS[op] || RUNTIME_SCHEDULER_OPS[op];
  if (!def) return Promise.reject(gatewayUnavailable('unknown operation'));
  // WMM-20261207-03: per-op бюджет по умолчанию (check 45с / import 15с,
  // остальные — прежние 5с); явный timeoutMs вызывающего остаётся выше.
  const effectiveTimeout = timeoutMs !== undefined ? timeoutMs : proxyTimeoutForOp(op);
  let path = def.path;
  if (path.includes(':profileId')) {
    if (typeof profileId !== 'string' || !PROFILE_ID_RE.test(profileId)) {
      return Promise.reject(gatewayUnavailable('invalid profile id'));
    }
    path = path.replace(':profileId', encodeURIComponent(profileId.toLowerCase()));
  } else if (profileId !== undefined) {
    return Promise.reject(gatewayUnavailable('unexpected profile id'));
  }
  // WMM-20260926-02: proxy detail paths substitute one canonical positive
  // integer only; nothing else influences the upstream path.
  if (path.includes(':proxyId')) {
    if (!isCanonicalGatewayProxyId(proxyId)) {
      return Promise.reject(gatewayUnavailable('invalid proxy id'));
    }
    path = path.replace(':proxyId', encodeURIComponent(String(Number(proxyId))));
  } else if (proxyId !== undefined) {
    return Promise.reject(gatewayUnavailable('unexpected proxy id'));
  }
  if (path.includes(':extensionId')) {
    if (typeof extensionId !== 'string' || !/^(?:[0-9a-f-]{36}|[A-Za-z0-9_-]{1,128})$/i.test(extensionId)) return Promise.reject(gatewayUnavailable('invalid extension id'));
    path = path.replace(':extensionId', encodeURIComponent(extensionId));
  } else if (extensionId !== undefined) return Promise.reject(gatewayUnavailable('unexpected extension id'));
  if (path.includes(':runId')) {
    if (typeof runId !== 'string' || !RUN_ID_RE.test(runId)) return Promise.reject(gatewayUnavailable('invalid run id'));
    path = path.replace(':runId', encodeURIComponent(runId.toLowerCase()));
  } else if (runId !== undefined) return Promise.reject(gatewayUnavailable('unexpected run id'));
  if (path.includes(':scheduleId')) {
    if (typeof scheduleId !== 'string' || !SCHED_UUID_RE.test(scheduleId)) {
      return Promise.reject(gatewayUnavailable('invalid schedule id'));
    }
    path = path.replace(':scheduleId', encodeURIComponent(scheduleId.toLowerCase()));
  } else if (scheduleId !== undefined) return Promise.reject(gatewayUnavailable('unexpected schedule id'));
  if (path.includes(':occurrenceId')) {
    if (typeof occurrenceId !== 'string' || !SCHED_UUID_RE.test(occurrenceId)) {
      return Promise.reject(gatewayUnavailable('invalid occurrence id'));
    }
    path = path.replace(':occurrenceId', encodeURIComponent(occurrenceId.toLowerCase()));
  } else if (occurrenceId !== undefined) return Promise.reject(gatewayUnavailable('unexpected occurrence id'));
  // WMM-20261212-01: runs-history pagination. Only canonical integers inside
  // bounds are stringified into the path; nothing else can shape the
  // upstream URL (mirrors the :runId guard above).
  if (path.includes(':limit')) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      return Promise.reject(gatewayUnavailable('invalid limit'));
    }
    if (!Number.isInteger(offset) || offset < 0 || offset > 999999) {
      return Promise.reject(gatewayUnavailable('invalid offset'));
    }
    path = path.replace(':limit', String(limit)).replace(':offset', String(offset));
  } else if (limit !== undefined || offset !== undefined) {
    return Promise.reject(gatewayUnavailable('unexpected pagination'));
  }
  if (!isAllowedRuntimePath(path) || !isAllowedRuntimeMethod(def.method, path)) {
    return Promise.reject(gatewayUnavailable('forbidden target'));
  }
  let payload = null;
  if (def.binary) {
    if (!Buffer.isBuffer(body) || body.length === 0 || body.length > 20 * 1024 * 1024) return Promise.reject(gatewayUnavailable('invalid binary body'));
    payload = body;
  } else if (body !== undefined && body !== null) {
    try {
      payload = JSON.stringify(body);
    } catch {
      return Promise.reject(gatewayUnavailable('unserializable body'));
    }
    const maxBody = op === 'batchCreate'
      ? RUNTIME_PROFILE_BATCH_MAX_BODY_BYTES
      : op === 'importProxies'
        ? RUNTIME_PROXY_IMPORT_MAX_BODY_BYTES
        : RUNTIME_PROFILE_MAX_BODY_BYTES;
    if (Buffer.byteLength(payload, 'utf8') > maxBody) {
      return Promise.reject(gatewayUnavailable('body too large'));
    }
  }
  if (typeof requestFn === 'function') {
    return requestFn({ bearerToken, host, op, method: def.method, path, body }).then(
      (res) => (def.text ? normalizeUpstreamTextResult(res, responseLimit) : normalizeUpstreamResult(res, responseLimit)),
      () => { throw gatewayUnavailable('upstream failed'); },
    );
  }
  return new Promise((resolve, reject) => {
    const headers = {
      Authorization: `Bearer ${bearerToken}`,
      Accept: 'application/json',
      Connection: 'close',
    };
    if (payload !== null) {
      headers['Content-Type'] = def.binary ? 'application/zip' : 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(
      {
        host,
        port: RUNTIME_GATEWAY_PORT,
        path,
        method: def.method,
        headers,
        timeout: effectiveTimeout,
        agent: false,
      },
      (res) => {
        const chunks = [];
        let total = 0;
        let oversized = false;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > responseLimit) {
            oversized = true;
            try { req.destroy(); } catch { /* ignore */ }
            try { res.destroy(); } catch { /* ignore */ }
          } else {
            chunks.push(chunk);
          }
        });
        res.on('end', () => {
          if (oversized) {
            reject(gatewayUnavailable('oversized upstream'));
            return;
          }
          const text = Buffer.concat(chunks).toString('utf8');
          if (def.text && res.statusCode >= 200 && res.statusCode < 300) {
            resolve({ status: res.statusCode, body: text });
            return;
          }
          if (res.statusCode === 204 && def.method === 'DELETE') {
            if (text.length === 0) {
              resolve({ status: 204, body: null });
              return;
            }
          }
          let json = null;
          let parsed = true;
          try {
            json = text.length === 0 ? null : JSON.parse(text);
          } catch {
            parsed = false;
          }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            if (!parsed) {
              reject(gatewayUnavailable('malformed upstream'));
              return;
            }
            reject(gatewayUpstreamError(res.statusCode, json));
            return;
          }
          if (!parsed) {
            reject(gatewayUnavailable('malformed upstream'));
            return;
          }
          resolve({ status: res.statusCode, body: json });
        });
      },
    );
    req.on('timeout', () => {
      try { req.destroy(); } catch { /* ignore */ }
      reject(gatewayUnavailable('upstream timeout'));
    });
    req.on('error', () => reject(gatewayUnavailable('upstream connection failed')));
    req.setTimeout(effectiveTimeout);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function requestAutomationRuntime(options = {}) {
  return requestRuntime({ ...options, timeoutMs: options.timeoutMs || 45000, responseLimit: options.responseLimit || 256 * 1024 });
}

const SCHED_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Typed runtime request for the scheduler v1 slice (WMM-20261007-01).
 * Op is selected from RUNTIME_SCHEDULER_OPS; schedule/occurrence ids are
 * validated UUIDs substituted server-side; bodies are bounded JSON objects
 * (no host/port/path/credential fields — the runtime validates keys).
 */
function requestSchedulerRuntime({
  bearerToken,
  host,
  op,
  scheduleId,
  occurrenceId,
  body,
  timeoutMs = RUNTIME_PROFILE_TIMEOUT_MS,
  responseLimit = RUNTIME_PROFILE_MAX_RESPONSE_BYTES,
  requestFn,
} = {}) {
  if (!bearerToken || typeof bearerToken !== 'string') {
    return Promise.reject(gatewayUnavailable('missing credential'));
  }
  try {
    assertValidRuntimeAlias(host);
  } catch {
    return Promise.reject(gatewayUnavailable('invalid target'));
  }
  const def = RUNTIME_SCHEDULER_OPS[op];
  if (!def) return Promise.reject(gatewayUnavailable('unknown operation'));
  let path = def.path;
  if (path.includes(':scheduleId')) {
    if (typeof scheduleId !== 'string' || !SCHED_UUID_RE.test(scheduleId)) {
      return Promise.reject(gatewayUnavailable('invalid schedule id'));
    }
    path = path.replace(':scheduleId', encodeURIComponent(scheduleId.toLowerCase()));
  }
  if (path.includes(':occurrenceId')) {
    if (typeof occurrenceId !== 'string' || !SCHED_UUID_RE.test(occurrenceId)) {
      return Promise.reject(gatewayUnavailable('invalid occurrence id'));
    }
    path = path.replace(':occurrenceId', encodeURIComponent(occurrenceId.toLowerCase()));
  }
  if (!isAllowedRuntimePath(path) || !isAllowedRuntimeMethod(def.method, path)) {
    return Promise.reject(gatewayUnavailable('forbidden target'));
  }
  let payload = null;
  if (body !== undefined && body !== null) {
    if (typeof body !== 'object' || Array.isArray(body)) {
      return Promise.reject(gatewayUnavailable('invalid body'));
    }
    try {
      payload = JSON.stringify(body);
    } catch {
      return Promise.reject(gatewayUnavailable('unserializable body'));
    }
    if (Buffer.byteLength(payload, 'utf8') > RUNTIME_SCHEDULER_MAX_BODY_BYTES) {
      return Promise.reject(gatewayUnavailable('body too large'));
    }
  } else if (def.method === 'POST' || def.method === 'PATCH') {
    payload = JSON.stringify({});
  }
  if (typeof requestFn === 'function') {
    return requestFn({ bearerToken, host, op, method: def.method, path, body: payload ? JSON.parse(payload) : undefined }).then(
      (res) => normalizeUpstreamResult(res, responseLimit),
      () => { throw gatewayUnavailable('upstream failed'); },
    );
  }
  return requestRuntime({ bearerToken, host, op, scheduleId, occurrenceId, body: payload ? JSON.parse(payload) : undefined, timeoutMs, responseLimit, requestFn });
}

/**
 * Typed runtime request for the manual browser lifecycle slice. The router
 * selects `op` from RUNTIME_BROWSER_OPS and substitutes a validated UUID
 * profileId; nothing else influences method/path/host. Start/Stop accept
 * only an empty JSON object (bounded to 4 KiB); Status sends no body.
 * Fixed headers only; browser cookies, CSRF, Host, X-Forwarded-* and
 * arbitrary headers are never forwarded.
 */
function requestBrowserRuntime({
  bearerToken,
  host,
  op,
  profileId,
  body,
  timeoutMs = RUNTIME_BROWSER_TIMEOUT_MS,
  responseLimit = RUNTIME_PROFILE_MAX_RESPONSE_BYTES,
  requestFn,
} = {}) {
  if (!bearerToken || typeof bearerToken !== 'string') {
    return Promise.reject(gatewayUnavailable('missing credential'));
  }
  try {
    assertValidRuntimeAlias(host);
  } catch {
    return Promise.reject(gatewayUnavailable('invalid target'));
  }
  const def = RUNTIME_BROWSER_OPS[op];
  if (!def) return Promise.reject(gatewayUnavailable('unknown operation'));
  if (typeof profileId !== 'string' || !PROFILE_ID_RE.test(profileId)) {
    return Promise.reject(gatewayUnavailable('invalid profile id'));
  }
  const path = def.path.replace(':profileId', encodeURIComponent(profileId.toLowerCase()));
  if (!isAllowedBrowserPath(path) || !isAllowedBrowserMethod(def.method, path)) {
    return Promise.reject(gatewayUnavailable('forbidden target'));
  }
  let payload = null;
  if (op === 'browserStatus') {
    if (body !== undefined && body !== null) {
      return Promise.reject(gatewayUnavailable('unexpected body'));
    }
  } else {
    const effective = body === undefined || body === null ? {} : body;
    if (typeof effective !== 'object' || Array.isArray(effective) || Object.keys(effective).length > 0) {
      return Promise.reject(gatewayUnavailable('invalid body'));
    }
    try {
      payload = JSON.stringify(effective);
    } catch {
      return Promise.reject(gatewayUnavailable('unserializable body'));
    }
    if (Buffer.byteLength(payload, 'utf8') > RUNTIME_BROWSER_MAX_BODY_BYTES) {
      return Promise.reject(gatewayUnavailable('body too large'));
    }
  }
  if (typeof requestFn === 'function') {
    return requestFn({ bearerToken, host, op, method: def.method, path, body: payload ? JSON.parse(payload) : undefined }).then(
      (res) => normalizeUpstreamResult(res, responseLimit),
      () => { throw gatewayUnavailable('upstream failed'); },
    );
  }
  return new Promise((resolve, reject) => {
    const headers = {
      Authorization: `Bearer ${bearerToken}`,
      Accept: 'application/json',
      Connection: 'close',
    };
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload, 'utf8');
    }
    const req = http.request(
      {
        host,
        port: RUNTIME_GATEWAY_PORT,
        path,
        method: def.method,
        headers,
        timeout: timeoutMs,
        agent: false,
      },
      (res) => {
        const chunks = [];
        let total = 0;
        let oversized = false;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > responseLimit) {
            oversized = true;
            try { req.destroy(); } catch { /* ignore */ }
            try { res.destroy(); } catch { /* ignore */ }
          } else {
            chunks.push(chunk);
          }
        });
        res.on('end', () => {
          if (oversized) {
            reject(gatewayUnavailable('oversized upstream'));
            return;
          }
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          let parsed = true;
          try {
            json = text.length === 0 ? null : JSON.parse(text);
          } catch {
            parsed = false;
          }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            if (!parsed) {
              reject(gatewayUnavailable('malformed upstream'));
              return;
            }
            reject(gatewayUpstreamError(res.statusCode, json));
            return;
          }
          if (!parsed) {
            reject(gatewayUnavailable('malformed upstream'));
            return;
          }
          resolve({ status: res.statusCode, body: json });
        });
      },
    );
    req.on('timeout', () => {
      try { req.destroy(); } catch { /* ignore */ }
      reject(gatewayUnavailable('upstream timeout'));
    });
    req.on('error', () => reject(gatewayUnavailable('upstream connection failed')));
    req.setTimeout(timeoutMs);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

/**
 * Typed runtime request for the cookie slice. The router selects `op` from
 * RUNTIME_COOKIE_OPS and substitutes a validated UUID profileId; nothing
 * else influences method/path/host. Fixed headers only
 * (Authorization/Accept/Content-Type/Connection); browser cookies, CSRF,
 * Host, X-Forwarded-* and arbitrary headers are never forwarded.
 *
 * Only `importCookies` accepts a body ({ format, content }, bounded to
 * RUNTIME_COOKIE_MAX_BODY_BYTES); every other op rejects a body. The
 * netscape export op resolves text/plain (bounded to responseLimit);
 * all other ops resolve parsed JSON. Rejects with RUNTIME_UNAVAILABLE on
 * DNS/connect/timeout/malformed/oversized, or with RUNTIME_UPSTREAM (status
 * + parsed body attached, never relayed verbatim) on non-2xx.
 */
function requestCookieRuntime({
  bearerToken,
  host,
  op,
  profileId,
  body,
  timeoutMs,
  responseLimit = RUNTIME_COOKIE_MAX_RESPONSE_BYTES,
  requestFn,
} = {}) {
  if (!bearerToken || typeof bearerToken !== 'string') {
    return Promise.reject(gatewayUnavailable('missing credential'));
  }
  try {
    assertValidRuntimeAlias(host);
  } catch {
    return Promise.reject(gatewayUnavailable('invalid target'));
  }
  const def = RUNTIME_COOKIE_OPS[op];
  if (!def) return Promise.reject(gatewayUnavailable('unknown operation'));
  if (typeof profileId !== 'string' || !PROFILE_ID_RE.test(profileId)) {
    return Promise.reject(gatewayUnavailable('invalid profile id'));
  }
  const path = def.path.replace(':profileId', encodeURIComponent(profileId.toLowerCase()));
  if (!isAllowedCookiePath(path) || !isAllowedCookieMethod(def.method, path)) {
    return Promise.reject(gatewayUnavailable('forbidden target'));
  }
  const effectiveTimeout = timeoutMs !== undefined ? timeoutMs : cookieTimeoutForOp(op);
  let payload = null;
  if (op === 'importCookies') {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return Promise.reject(gatewayUnavailable('invalid body'));
    }
    try {
      payload = JSON.stringify(body);
    } catch {
      return Promise.reject(gatewayUnavailable('unserializable body'));
    }
    if (Buffer.byteLength(payload, 'utf8') > RUNTIME_COOKIE_MAX_BODY_BYTES) {
      return Promise.reject(gatewayUnavailable('body too large'));
    }
  } else if (body !== undefined && body !== null) {
    return Promise.reject(gatewayUnavailable('unexpected body'));
  }
  if (typeof requestFn === 'function') {
    return requestFn({ bearerToken, host, op, method: def.method, path, body }).then(
      (res) => (def.text ? normalizeUpstreamTextResult(res, responseLimit) : normalizeUpstreamResult(res, responseLimit)),
      () => { throw gatewayUnavailable('upstream failed'); },
    );
  }
  return new Promise((resolve, reject) => {
    const headers = {
      Authorization: `Bearer ${bearerToken}`,
      Accept: def.text ? 'text/plain' : 'application/json',
      Connection: 'close',
    };
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload, 'utf8');
    }
    const req = http.request(
      {
        host,
        port: RUNTIME_GATEWAY_PORT,
        path,
        method: def.method,
        headers,
        timeout: effectiveTimeout,
        agent: false,
      },
      (res) => {
        const chunks = [];
        let total = 0;
        let oversized = false;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > responseLimit) {
            oversized = true;
            try { req.destroy(); } catch { /* ignore */ }
            try { res.destroy(); } catch { /* ignore */ }
          } else {
            chunks.push(chunk);
          }
        });
        res.on('end', () => {
          if (oversized) {
            reject(gatewayUnavailable('oversized upstream'));
            return;
          }
          const text = Buffer.concat(chunks).toString('utf8');
          if (def.text) {
            if (res.statusCode < 200 || res.statusCode >= 300) {
              let parsed = null;
              try {
                parsed = text.length === 0 ? null : JSON.parse(text);
              } catch {
                reject(gatewayUnavailable('malformed upstream'));
                return;
              }
              reject(gatewayUpstreamError(res.statusCode, parsed));
              return;
            }
            if (res.statusCode === 204 && def.method === 'DELETE') {
              resolve({ status: 204, body: null });
              return;
            }
            resolve({ status: res.statusCode, body: text });
            return;
          }
          if (res.statusCode === 204 && def.method === 'DELETE') {
            if (text.length === 0) {
              resolve({ status: 204, body: null });
              return;
            }
          }
          let json = null;
          let parsed = true;
          try {
            json = text.length === 0 ? null : JSON.parse(text);
          } catch {
            parsed = false;
          }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            if (!parsed) {
              reject(gatewayUnavailable('malformed upstream'));
              return;
            }
            reject(gatewayUpstreamError(res.statusCode, json));
            return;
          }
          if (!parsed) {
            reject(gatewayUnavailable('malformed upstream'));
            return;
          }
          resolve({ status: res.statusCode, body: json });
        });
      },
    );
    req.on('timeout', () => {
      try { req.destroy(); } catch { /* ignore */ }
      reject(gatewayUnavailable('upstream timeout'));
    });
    req.on('error', () => reject(gatewayUnavailable('upstream connection failed')));
    req.setTimeout(effectiveTimeout);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

// Backup export slice (WMM-20261014-06): two literal operations onto the
// narrow runtime-internal backup adapter (/api/internal/backups). Same
// private per-user channel, fixed headers, no query/redirect/upgrade/
// WebSocket. The list op resolves bounded JSON; the download op resolves
// a Buffer up to BACKUP_DOWNLOAD_MAX_BYTES (64 MiB) — a metadata DB is
// far below the bound, oversized degrades to RUNTIME_UNAVAILABLE. The
// download op substitutes one strictly-validated backup filename; the
// runtime re-validates the name shape and realpath containment itself.
const RUNTIME_BACKUP_TIMEOUT_MS = 5000;
const RUNTIME_BACKUP_DOWNLOAD_TIMEOUT_MS = 30000;
const BACKUP_DOWNLOAD_MAX_BYTES = 64 * 1024 * 1024;

const RUNTIME_BACKUP_OPS = Object.freeze({
  listBackups: Object.freeze({ method: 'GET', path: '/api/internal/backups' }),
  downloadBackup: Object.freeze({ method: 'GET', path: '/api/internal/backups/:filename', binaryResponse: true }),
  restoreStageBackup: Object.freeze({ method: 'POST', path: '/api/internal/backups/restore-stage', binary: true }),
});

const BACKUP_UPLOAD_MAX_BYTES = 64 * 1024 * 1024;

// MUST stay identical to src/backup/export.js (runtime adapter) and
// src/control-plane/backup-serializers.js (CP allowlist serializer) —
// a deliberate triple allowlist pinned by tests at every layer; not
// sharing an import, because a shared module would drag ../logger
// across the CP/runtime boundary.
// app_YYYYMMDD_HHMMSS[-N].db only. Traversal, encoded slashes, null bytes
// and absolute paths fail before any runtime contact.
const BACKUP_FILENAME_RE = /^app_\d{8}_\d{6}(-\d+)?\.db$/;

function isAllowedBackupPath(path) {
  if (path === '/api/internal/backups') return true;
  const m = String(path || '').match(/^\/api\/internal\/backups\/(.+)$/);
  return !!m && BACKUP_FILENAME_RE.test(m[1]);
}

function isAllowedBackupMethod(method, path) {
  if (path === '/api/internal/backups/restore-stage') {
    return String(method || '').toUpperCase() === 'POST';
  }
  return String(method || '').toUpperCase() === 'GET' && isAllowedBackupPath(path);
}

/**
 * Typed runtime request for the backup export slice. Op from
 * RUNTIME_BACKUP_OPS; filename is validated server-side and substituted
 * only when the op carries one. Fixed headers only. Resolves
 * { status, body } where body is the parsed JSON list or a Buffer for the
 * download op. Rejects with RUNTIME_UNAVAILABLE on
 * DNS/connect/timeout/malformed/oversized, or with RUNTIME_UPSTREAM
 * (status + parsed body attached, never relayed verbatim) on non-2xx.
 */
function requestBackupRuntime({
  bearerToken,
  host,
  op,
  filename,
  body,
  timeoutMs,
  responseLimit = RUNTIME_PROFILE_MAX_RESPONSE_BYTES,
  requestFn,
} = {}) {
  if (!bearerToken || typeof bearerToken !== 'string') {
    return Promise.reject(gatewayUnavailable('missing credential'));
  }
  try {
    assertValidRuntimeAlias(host);
  } catch {
    return Promise.reject(gatewayUnavailable('invalid target'));
  }
  const def = RUNTIME_BACKUP_OPS[op];
  if (!def) return Promise.reject(gatewayUnavailable('unknown operation'));
  let path = def.path;
  if (path.includes(':filename')) {
    if (typeof filename !== 'string' || !BACKUP_FILENAME_RE.test(filename)) {
      return Promise.reject(gatewayUnavailable('invalid backup filename'));
    }
    path = path.replace(':filename', encodeURIComponent(filename));
  } else if (filename !== undefined) {
    return Promise.reject(gatewayUnavailable('unexpected filename'));
  }
  if (!isAllowedBackupPath(path) || !isAllowedBackupMethod(def.method, path)) {
    return Promise.reject(gatewayUnavailable('forbidden target'));
  }
  const effectiveTimeout = timeoutMs !== undefined
    ? timeoutMs
    : (op === 'downloadBackup' ? RUNTIME_BACKUP_DOWNLOAD_TIMEOUT_MS : RUNTIME_BACKUP_TIMEOUT_MS);
  const effectiveLimit = def.binaryResponse ? BACKUP_DOWNLOAD_MAX_BYTES : responseLimit;
  // Binary-запрос (restore-stage): тело — Buffer, bounds проверяются до
  // отправки (симметрия download: 64МиБ BACKUP_UPLOAD_MAX_BYTES).
  let payload = null;
  if (def.binary) {
    if (!Buffer.isBuffer(body) || body.length === 0 || body.length > BACKUP_UPLOAD_MAX_BYTES) {
      return Promise.reject(gatewayUnavailable('invalid binary body'));
    }
    payload = body;
  }
  if (typeof requestFn === 'function') {
    return requestFn({ bearerToken, host, op, method: def.method, path, body: payload }).then(
      (res) => {
        if (def.binaryResponse) {
          return normalizeUpstreamBinaryResult(res, effectiveLimit);
        }
        const normalized = normalizeUpstreamResult(res, effectiveLimit);
        // List op contract: body must be a JSON array of backup DTOs.
        if (!Array.isArray(normalized.body)) throw gatewayUnavailable('malformed upstream');
        return normalized;
      },
      () => { throw gatewayUnavailable('upstream failed'); },
    );
  }
  return new Promise((resolve, reject) => {
    const headers = {
      Authorization: `Bearer ${bearerToken}`,
      Accept: def.binaryResponse ? 'application/x-sqlite3' : 'application/json',
      Connection: 'close',
    };
    if (payload !== null) {
      headers['Content-Type'] = 'application/x-sqlite3';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(
      {
        host,
        port: RUNTIME_GATEWAY_PORT,
        path,
        method: def.method,
        headers,
        timeout: effectiveTimeout,
        agent: false,
      },
      (res) => {
        const chunks = [];
        let total = 0;
        let oversized = false;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > effectiveLimit) {
            oversized = true;
            try { req.destroy(); } catch { /* ignore */ }
            try { res.destroy(); } catch { /* ignore */ }
          } else {
            chunks.push(chunk);
          }
        });
        res.on('end', () => {
          if (oversized) {
            reject(gatewayUnavailable('oversized upstream'));
            return;
          }
          if (def.binaryResponse) {
            if (res.statusCode < 200 || res.statusCode >= 300) {
              reject(gatewayUpstreamError(res.statusCode, null));
              return;
            }
            const buffer = Buffer.concat(chunks);
            if (buffer.length === 0) {
              // A backup file is never empty; an empty 2xx is a malformed
              // upstream, not a valid download.
              reject(gatewayUnavailable('malformed upstream'));
              return;
            }
            resolve({ status: res.statusCode, body: buffer });
            return;
          }
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          let parsed = true;
          try {
            json = text.length === 0 ? null : JSON.parse(text);
          } catch {
            parsed = false;
          }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            if (!parsed) {
              reject(gatewayUnavailable('malformed upstream'));
              return;
            }
            reject(gatewayUpstreamError(res.statusCode, json));
            return;
          }
          if (!parsed || !Array.isArray(json)) {
            reject(gatewayUnavailable('malformed upstream'));
            return;
          }
          resolve({ status: res.statusCode, body: json });
        });
      },
    );
    req.on('timeout', () => {
      try { req.destroy(); } catch { /* ignore */ }
      reject(gatewayUnavailable('upstream timeout'));
    });
    req.on('error', () => reject(gatewayUnavailable('upstream connection failed')));
    req.setTimeout(effectiveTimeout);
    req.end();
  });
}

function normalizeUpstreamBinaryResult(res, responseLimit) {
  // Test seam for the backup download op: stubs return either a raw Buffer
  // or { status, body: Buffer } (or an error envelope { status } without a
  // Buffer, which must surface as RUNTIME_UPSTREAM, not malformed).
  let status = 200;
  let body = res;
  if (res && typeof res === 'object' && !Array.isArray(res)
    && Number.isInteger(res.status)) {
    status = res.status;
    body = res.body;
  }
  if (!Buffer.isBuffer(body)) {
    if (status < 200 || status >= 300) {
      throw gatewayUpstreamError(status, null);
    }
    throw gatewayUnavailable('malformed upstream');
  }
  if (status < 200 || status >= 300) {
    throw gatewayUpstreamError(status, null);
  }
  if (body.length === 0) throw gatewayUnavailable('malformed upstream');
  if (body.length > responseLimit) throw gatewayUnavailable('oversized upstream');
  return { status, body };
}

function normalizeUpstreamResult(res, responseLimit) {
  // Test seam: requestFn stubs return either a raw body or { status, body }.
  let status = 200;
  let body = res;
  if (res && typeof res === 'object' && !Array.isArray(res)
    && 'status' in res && 'body' in res
    && Number.isInteger(res.status)) {
    status = res.status;
    body = res.body;
  }
  if (status < 200 || status >= 300) {
    if (body !== null && body !== undefined && typeof body !== 'object') {
      throw gatewayUnavailable('malformed upstream');
    }
    throw gatewayUpstreamError(status, body);
  }
  if (body !== null && body !== undefined) {
    let size = 0;
    try {
      size = Buffer.byteLength(JSON.stringify(body), 'utf8');
    } catch {
      throw gatewayUnavailable('malformed upstream');
    }
    if (size > responseLimit) throw gatewayUnavailable('oversized upstream');
    if (typeof body !== 'object') {
      throw gatewayUnavailable('malformed upstream');
    }
  }
  return { status, body };
}

function normalizeUpstreamTextResult(res, responseLimit) {
  // Test seam for the netscape export op: stubs return either a raw string
  // or { status, body: string|null }.
  let status = 200;
  let body = res;
  if (res && typeof res === 'object' && !Array.isArray(res)
    && 'status' in res && 'body' in res
    && Number.isInteger(res.status)) {
    status = res.status;
    body = res.body;
  }
  if (status < 200 || status >= 300) {
    if (body !== null && body !== undefined && typeof body !== 'object') {
      throw gatewayUnavailable('malformed upstream');
    }
    throw gatewayUpstreamError(status, body);
  }
  if (body !== null && body !== undefined) {
    if (typeof body !== 'string') throw gatewayUnavailable('malformed upstream');
    if (Buffer.byteLength(body, 'utf8') > responseLimit) throw gatewayUnavailable('oversized upstream');
  }
  return { status, body };
}

module.exports = {
  RUNTIME_GATEWAY_PORT,
  RUNTIME_GATEWAY_PATH,
  RUNTIME_GATEWAY_TIMEOUT_MS,
  RUNTIME_GATEWAY_MAX_BYTES,
  fetchRuntimeHealth,
  RUNTIME_PROFILE_TIMEOUT_MS,
  RUNTIME_PROFILE_MAX_BODY_BYTES,
  RUNTIME_PROFILE_BATCH_MAX_BODY_BYTES,
  RUNTIME_PROFILE_MAX_RESPONSE_BYTES,
  RUNTIME_PROXY_CHECK_TIMEOUT_MS,
  RUNTIME_PROXY_IMPORT_TIMEOUT_MS,
  RUNTIME_PROXY_IMPORT_MAX_BODY_BYTES,
  proxyTimeoutForOp,
  RUNTIME_PROFILE_OPS,
  isAllowedRuntimePath,
  isAllowedRuntimeMethod,
  isCanonicalGatewayProxyId,
  requestRuntime,
  requestAutomationRuntime,
  RUNTIME_BROWSER_TIMEOUT_MS,
  RUNTIME_BROWSER_START_TIMEOUT_MS,
  RUNTIME_BROWSER_STOP_TIMEOUT_MS,
  RUNTIME_BROWSER_MAX_BODY_BYTES,
  RUNTIME_BROWSER_OPS,
  requestBrowserRuntime,
  RUNTIME_COOKIE_TIMEOUT_MS,
  RUNTIME_COOKIE_IMPORT_TIMEOUT_MS,
  RUNTIME_COOKIE_EXPORT_TIMEOUT_MS,
  RUNTIME_COOKIE_MAX_BODY_BYTES,
  RUNTIME_COOKIE_MAX_RESPONSE_BYTES,
  RUNTIME_COOKIE_OPS,
  isAllowedCookiePath,
  isAllowedCookieMethod,
  cookieTimeoutForOp,
  requestCookieRuntime,
  RUNTIME_AUTOMATION_OPS,
  RUNTIME_SCHEDULER_MAX_BODY_BYTES,
  RUNTIME_SCHEDULER_OPS,
  requestSchedulerRuntime,
  RUNTIME_DISTRIBUTE_OPS,
  DISTRIBUTE_OP_TIMEOUT_MS,
  DISTRIBUTE_OP_START_TIMEOUT_MS,
  DISTRIBUTE_OP_APPLY_TIMEOUT_MS,
  DISTRIBUTE_OP_MAX_BODY_BYTES,
  isAllowedDistributePath,
  isAllowedDistributeMethod,
  requestDistributeRuntime,
  RUNTIME_SYSTEM_OPS,
  RUNTIME_SYSTEM_STATS_PATH,
  RUNTIME_SYSTEM_TIMEOUT_MS,
  RUNTIME_SYSTEM_MAX_RESPONSE_BYTES,
  isAllowedSystemPath,
  isAllowedSystemMethod,
  requestSystemStats,
  RUNTIME_RETENTION_OPS,
  RUNTIME_RETENTION_PATH,
  RUNTIME_RETENTION_RUN_PATH,
  RUNTIME_RETENTION_TIMEOUT_MS,
  RUNTIME_RETENTION_RUN_TIMEOUT_MS,
  RUNTIME_RETENTION_MAX_RESPONSE_BYTES,
  isAllowedRetentionPath,
  isAllowedRetentionMethod,
  requestRetentionRuntime,
  RUNTIME_BACKUP_TIMEOUT_MS,
  RUNTIME_BACKUP_DOWNLOAD_TIMEOUT_MS,
  BACKUP_DOWNLOAD_MAX_BYTES,
  RUNTIME_BACKUP_OPS,
  isAllowedBackupPath,
  isAllowedBackupMethod,
  requestBackupRuntime,
};
