'use strict';

/**
 * Public authenticated noVNC stream gateway (WMM-20260925-02 §4.3).
 *
 * Single public upgrade on the same control-plane HTTP(S) server, `ws` in
 * `noServer` mode (never an Express router):
 *
 *   GET /api/v1/browser-stream
 *
 * Strict handshake BEFORE any runtime contact: exact path, no query, GET
 * with valid WebSocket headers, exactly one
 * `Sec-WebSocket-Protocol: webmm.stream.<opaque-token>`, valid session,
 * configured-Origin/Host check and rate limit. Only then is the ticket
 * atomically consumed (session/user bound; fixed profile/instance come from
 * the consumed ticket) and the runtime alias + derived HMAC Bearer resolved
 * through the existing resolver. The browser never supplies host, port,
 * path, container or credential.
 *
 * Timeouts: upgrade/auth <= 5 s, private bridge connect <= 10 s, close
 * handshake <= 30 s. Failures close with 1008 and one fixed reason only
 * (`STREAM_UNAUTHORIZED`, `STREAM_UNAVAILABLE`, `BROWSER_NOT_RUNNING`):
 * no JSON, stack, endpoint or token is ever emitted.
 *
 * Active sockets live in an in-memory registry keyed by ticket/instance
 * (never an auth source, no token strings) for scoped Stop/logout/shutdown
 * close; entries clear on close/error/shutdown.
 */

const { WebSocketServer, WebSocket } = require('ws');
const { tokenFromProtocolHeader } = require('./stream-tickets');
const { createBufferedPipe } = require('../api/stream-bridge');

const STREAM_WS_PATH = '/api/v1/browser-stream';
const STREAM_AUTH_TIMEOUT_MS = 5000;
const STREAM_BRIDGE_CONNECT_TIMEOUT_MS = 10000;
const STREAM_CLOSE_TIMEOUT_MS = 30000;
const STREAM_RATE_LIMIT_MAX = 20;
const STREAM_RATE_LIMIT_WINDOW_MS = 60 * 1000;

const FAIL_UNAUTHORIZED = 'STREAM_UNAUTHORIZED';
const FAIL_UNAVAILABLE = 'STREAM_UNAVAILABLE';
const FAIL_NOT_RUNNING = 'BROWSER_NOT_RUNNING';

function getLogger(deps) {
  if (deps && deps.logger) return deps.logger;
  try { return require('../logger').logger; } catch { return console; }
}

function getDatabase(deps) {
  if (deps && deps.db) return deps.db;
  return require('./db').getControlPlaneDb();
}

function requestHost(req) {
  const host = (req.headers && req.headers.host) || '';
  return String(host).split(',')[0].trim().toLowerCase();
}

function invalidOriginConfig(message) {
  return Object.assign(new Error(message), { code: 'INVALID_ORIGIN_CONFIG' });
}

function isPrivateLanIpv4(host) {
  // RFC 1918 private ranges only (dev loop origin). Octets are validated so
  // strings like '10.0.0.999' never match.
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const octets = m.slice(1).map(Number);
  if (octets.some((n) => n > 255)) return false;
  const [a, b] = octets;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function normalizeConfiguredOrigin(value, { allowLocalDev = false } = {}) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalidOriginConfig('WEBMM_CP_PUBLIC_ORIGIN is required');
  }
  const raw = value.trim();
  if (raw.includes(',') || raw.includes('*')) throw invalidOriginConfig('Origin must be one exact value');
  let parsed;
  try { parsed = new URL(raw); } catch { throw invalidOriginConfig('Origin must be absolute'); }
  if (parsed.username || parsed.password || parsed.search || parsed.hash || (parsed.pathname !== '/' && parsed.pathname !== '')) {
    throw invalidOriginConfig('Origin must not include credentials, path, query, or fragment');
  }
  if (parsed.protocol === 'https:') return parsed.origin;
  const localHosts = new Set(['localhost', '127.0.0.1', '[::1]']);
  if (allowLocalDev && parsed.protocol === 'http:') {
    const host = parsed.hostname.toLowerCase();
    // Explicit loopback development HTTP, plus plain-HTTP access from the
    // same trusted LAN (RFC 1918) when the operator opens the dev server by
    // LAN IP. Production (devMode off) still requires HTTPS.
    if (localHosts.has(host) || isPrivateLanIpv4(host)) return parsed.origin;
  }
  throw invalidOriginConfig('Origin must be HTTPS (or explicit loopback development HTTP)');
}

function createOriginPolicy({ publicOrigin, devMode = false }) {
  return {
    origin: normalizeConfiguredOrigin(publicOrigin, { allowLocalDev: devMode }),
  };
}

function checkGatewayOrigin(req, policy) {
  const incoming = req.headers && req.headers.origin;
  if (typeof incoming !== 'string') return false;
  let normalized;
  try { normalized = new URL(incoming).origin; } catch { return false; }
  return normalized === policy.origin && requestHost(req) === new URL(policy.origin).host.toLowerCase();
}

/**
 * In-memory active stream registry. Scoped close only; never an auth
 * source and never holding token strings.
 */
function createStreamRegistry() {
  const byTicket = new Map();
  const byInstance = new Map();
  const bySession = new Map();
  const byUser = new Map();

  function addTo(map, key, ws) {
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(ws);
  }

  function removeFrom(map, key, ws) {
    const set = map.get(key);
    if (!set) return;
    set.delete(ws);
    if (set.size === 0) map.delete(key);
  }

  function track({ ticketId, browserInstanceId, sessionHash, userId }, ws) {
    addTo(byTicket, ticketId, ws);
    addTo(byInstance, `${browserInstanceId}`, ws);
    addTo(bySession, sessionHash, ws);
    addTo(byUser, userId, ws);
    const drop = () => {
      removeFrom(byTicket, ticketId, ws);
      removeFrom(byInstance, `${browserInstanceId}`, ws);
      removeFrom(bySession, sessionHash, ws);
      removeFrom(byUser, userId, ws);
    };
    ws.on('close', drop);
    ws.on('error', drop);
  }

  function closeSet(set, code) {
    for (const ws of Array.from(set)) {
      try {
        if (ws.readyState === WebSocket.OPEN) ws.close(code);
        else { try { ws.terminate(); } catch { /* ignore */ } }
      } catch { /* ignore */ }
    }
  }

  function closeInstance({ browserInstanceId }) {
    const set = byInstance.get(`${browserInstanceId}`);
    if (set) closeSet(set, 1000);
  }

  function closeSession(sessionHash) {
    const set = bySession.get(sessionHash);
    if (set) closeSet(set, 1000);
  }

  function closeUser(userId) {
    const set = byUser.get(userId);
    if (set) closeSet(set, 1000);
  }

  function closeAll() {
    for (const set of byTicket.values()) closeSet(set, 1001);
    byTicket.clear();
    byInstance.clear();
    bySession.clear();
    byUser.clear();
  }

  function activeCount() {
    let total = 0;
    for (const set of byTicket.values()) total += set.size;
    return total;
  }

  return { track, closeInstance, closeSession, closeUser, closeAll, activeCount };
}

function checkRateLimit(map, key, { max, windowMs, nowMs }) {
  const now = nowMs();
  let entries = map.get(key);
  if (!entries) {
    entries = [];
    map.set(key, entries);
  }
  while (entries.length > 0 && entries[0] <= now - windowMs) entries.shift();
  if (entries.length >= max) return false;
  entries.push(now);
  return true;
}

/**
 * Attach the public stream gateway to a control-plane HTTP server.
 */
function attachStreamGateway(server, deps = {}) {
  const logger = getLogger(deps);
  const devMode = deps.devMode !== undefined ? deps.devMode : process.env.WEBMM_CP_DEV_MODE === 'true';
  const originPolicy = createOriginPolicy({
    publicOrigin: deps.publicOrigin !== undefined ? deps.publicOrigin : process.env.WEBMM_CP_PUBLIC_ORIGIN,
    devMode,
  });
  const authTimeoutMs = deps.authTimeoutMs || STREAM_AUTH_TIMEOUT_MS;
  const bridgeTimeoutMs = deps.bridgeConnectTimeoutMs || STREAM_BRIDGE_CONNECT_TIMEOUT_MS;
  const closeTimeoutMs = deps.closeTimeoutMs || STREAM_CLOSE_TIMEOUT_MS;
  const rateMax = deps.rateLimitMax || STREAM_RATE_LIMIT_MAX;
  const rateWindow = deps.rateLimitWindowMs || STREAM_RATE_LIMIT_WINDOW_MS;
  const nowMs = deps.nowMs || Date.now;
  const WebSocketClient = deps.WebSocketClient || WebSocket;
  const registry = (deps.registry && typeof deps.registry.track === 'function')
    ? deps.registry
    : createStreamRegistry();
  const rateBuckets = new Map();

  const wss = new WebSocketServer({
    noServer: true,
    // Accept the handshake; strict single-protocol validation happens below
    // so every failure maps to the same 1008 + fixed reason contract.
    // Note: `ws` passes protocols as a Set — normalize before selecting.
    handleProtocols: (protocols) => {
      const list = Array.isArray(protocols) ? protocols : Array.from(protocols || []);
      return list.length > 0 ? list[0] : false;
    },
  });

  function resolveTarget(userId) {
    if (deps.resolveTarget) return deps.resolveTarget(userId);
    const { deriveRuntimeApiToken } = require('../runtime-auth');
    const { runtimeAliasForUser } = require('./user-ids');
    const key = deps.runtimeAuthKey !== undefined
      ? deps.runtimeAuthKey
      : (process.env.WEBMM_RUNTIME_AUTH_KEY || null);
    return {
      bearerToken: deriveRuntimeApiToken(userId, key),
      host: runtimeAliasForUser(userId),
    };
  }

  function dialBridge({ host, bearerToken, profileId, browserInstanceId }) {
    if (deps.dialBridge) {
      return deps.dialBridge({ host, bearerToken, profileId, browserInstanceId });
    }
    const { RUNTIME_GATEWAY_PORT } = require('./runtime-gateway');
    // DEV ONLY (host stand): with WEBMM_DEV_RUNTIME_URL set the runtime is a
    // host process on loopback and the container DNS alias does not resolve.
    // Only the dial target changes — alias, bearer and path stay as above.
    const devTarget = require('./webmm-dev-host-runtime').resolveLoopbackTarget(process.env);
    const url = devTarget
      ? `ws://${devTarget.host}:${devTarget.port}/api/browser-lifecycle/${profileId}/stream-bridge/${browserInstanceId}`
      : `ws://${host}:${RUNTIME_GATEWAY_PORT}/api/browser-lifecycle/${profileId}/stream-bridge/${browserInstanceId}`;
    return new Promise((resolve, reject) => {
      let settled = false;
      let client;
      try {
        client = new WebSocketClient(url, {
          headers: { Authorization: `Bearer ${bearerToken}` },
          handshakeTimeout: bridgeTimeoutMs,
        });
      } catch (err) {
        reject(err);
        return;
      }
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { client.terminate(); } catch { /* ignore */ }
          reject(new Error('bridge connect timeout'));
        }
      }, bridgeTimeoutMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
      client.once('open', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(client);
        }
      });
      client.once('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });
      client.once('unexpected-response', (_request, response) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          const err = new Error('bridge rejected upgrade');
          err.bridgeStatus = Number.isInteger(response.statusCode) ? response.statusCode : null;
          try { response.resume(); } catch { /* ignore */ }
          reject(err);
        }
      });
    });
  }

  function failClosed(ws, reason) {
    try {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(1008, reason);
      } else {
        try { ws.terminate(); } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
    const timer = setTimeout(() => { try { ws.terminate(); } catch { /* ignore */ } }, closeTimeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  async function handleConnection(ws, req) {
    // Buffer viewer frames from this tick: validation + bridge dial are
    // async, and VNC clients transmit immediately after `open`. The buffer
    // self-cleans on close; on success it flushes into the full-duplex pipe.
    const early = createBufferedPipe(ws, { closeTimeoutMs, WebSocketImpl: WebSocket });
    let stage = 'auth';
    const authDeadline = setTimeout(() => {
      logger.warn({ component: 'stream-gateway', reason: 'stream unavailable', stage }, 'Stream gateway timeout');
      deny( FAIL_UNAVAILABLE);
    }, authTimeoutMs);
    if (authDeadline && typeof authDeadline.unref === 'function') authDeadline.unref();
    const deny = (reason) => {
      // Permanent diagnostics: every rejected upgrade logs its gate stage.
      // No tokens, sessions, hosts or origins are logged — stage only.
      logger.warn({ component: 'stream-gateway', reason, stage }, 'Stream gateway upgrade rejected');
      failClosed(ws, reason);
    };
    try {
      // 1. Strict transport shape: GET, exact path, no query.
      if (String(req.method || '').toUpperCase() !== 'GET') {
        deny( FAIL_UNAUTHORIZED);
        return;
      }
      // 2. Exactly one opaque stream subprotocol.
      const token = tokenFromProtocolHeader(req.headers && req.headers['sec-websocket-protocol']);
      if (!token) {
        deny( FAIL_UNAUTHORIZED);
        return;
      }
      // 3. Origin/Host before any session or runtime work.
      if (!checkGatewayOrigin(req, originPolicy)) {
        deny( FAIL_UNAUTHORIZED);
        return;
      }
      // 4. Session from the HttpOnly cookie only — never a URL token.
      const sessions = require('./sessions');
      const rawId = sessions.parseSessionCookie((req.headers && req.headers.cookie) || '');
      let database;
      try {
        database = getDatabase(deps);
      } catch {
        deny( FAIL_UNAVAILABLE);
        return;
      }
      const verified = rawId ? sessions.verifySession(database, rawId) : null;
      if (!verified) {
        deny( FAIL_UNAUTHORIZED);
        return;
      }
      const userId = verified.user.user_id;
      const sessionHash = verified.session.session_hash;
      // 5. Rate limit per session before ticket consumption.
      if (!checkRateLimit(rateBuckets, `session:${sessionHash}`, { max: rateMax, windowMs: rateWindow, nowMs })) {
        deny( FAIL_UNAVAILABLE);
        return;
      }
      // 6. Atomic one-use consumption; fixed profile/instance from the row.
      const ticketStore = require('./stream-tickets');
      stage = 'ticket';
      const ticket = ticketStore.consumeStreamTicketForSession(database, {
        token,
        userId,
        sessionHash,
        nowMs: nowMs(),
      });
      if (!ticket) {
        deny( FAIL_UNAUTHORIZED);
        return;
      }
      // 7. Registry gate: no implicit ensure, no upstream call when the
      // user's runtime is not running.
      const registryStore = require('./registry');
      stage = 'registry';
      const entry = registryStore.getEntry(database, userId);
      if (!entry || entry.state !== 'running') {
        deny( FAIL_NOT_RUNNING);
        return;
      }
      // Track the viewer before the async bridge dial: a Stop/logout in the
      // dial window must still find and close this socket. The buffered pipe
      // drops the late upstream on arrival when already closed.
      registry.track({
        ticketId: ticket.ticketId,
        browserInstanceId: ticket.browserInstanceId,
        sessionHash,
        userId,
      }, ws);
      // 8. Server-derived routing only.
      let target;
      stage = 'target';
      try {
        target = resolveTarget(userId);
      } catch {
        logger.warn({ component: 'stream-gateway', reason: 'target unavailable' }, 'Stream target resolution failed');
        deny( FAIL_UNAVAILABLE);
        return;
      }
      // 9. Private bridge: the only component that dials the loopback target.
      // Authentication/authorization is complete at this point. Do not let
      // its 5s deadline cut short the separately bounded 10s bridge dial.
      clearTimeout(authDeadline);
      let upstream;
      stage = 'bridge';
      try {
        upstream = await dialBridge({
          host: target.host,
          bearerToken: target.bearerToken,
          profileId: ticket.profileId,
          browserInstanceId: ticket.browserInstanceId,
        });
      } catch (err) {
        logger.warn({
          component: 'stream-gateway',
          reason: 'bridge unavailable',
          bridgeStatus: err && Number.isInteger(err.bridgeStatus) ? err.bridgeStatus : null,
        }, 'Private bridge dial failed');
        deny( FAIL_UNAVAILABLE);
        return;
      }
      registry.track({
        ticketId: ticket.ticketId,
        browserInstanceId: ticket.browserInstanceId,
        sessionHash,
        userId,
      }, upstream);
      early.attach(upstream);
      // Observability: viewer bridged (user/instance only, never tokens).
      // Success was previously silent, which made stream diagnosis blind.
      const bridgedAt = Date.now();
      logger.info({ component: 'stream-gateway', userId, browserInstanceId: ticket.browserInstanceId }, 'Stream viewer bridged');
      ws.once('close', (code) => {
        logger.info({ component: 'stream-gateway', userId, browserInstanceId: ticket.browserInstanceId, code: Number.isInteger(code) ? code : null, durationMs: Date.now() - bridgedAt }, 'Stream viewer close');
      });
    } catch {
      logger.warn({ component: 'stream-gateway', reason: 'stream unavailable', stage }, 'Stream gateway failed');
      try { clearTimeout(authDeadline); } catch { /* ignore */ }
      deny( FAIL_UNAVAILABLE);
    }
  }

  function onUpgrade(req, socket, head) {
    let pathname = null;
    let hasQuery = false;
    try {
      const parsed = new URL(req.url, 'http://127.0.0.1');
      pathname = parsed.pathname;
      hasQuery = !!parsed.search;
    } catch { /* fail below */ }
    if (pathname !== STREAM_WS_PATH || hasQuery) {
      // No other public WebSocket endpoint exists on this listener. Reject
      // before ws/session/ticket/rate-limit work so foreign clients cannot
      // retain an upgrade socket.
      try {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      } catch { /* ignore */ }
      try { socket.destroy(); } catch { /* ignore */ }
      return;
    }
    // Upgrade/auth bounded: a socket that never completes validation is
    // destroyed instead of lingering.
    const guard = setTimeout(() => {
      try { socket.destroy(); } catch { /* ignore */ }
    }, authTimeoutMs + bridgeTimeoutMs);
    if (guard && typeof guard.unref === 'function') guard.unref();
    wss.handleUpgrade(req, socket, head, (ws) => {
      clearTimeout(guard);
      handleConnection(ws, req).catch(() => failClosed(ws, FAIL_UNAVAILABLE));
    });
  }

  server.on('upgrade', onUpgrade);

  const handle = {
    registry,
    detach: () => server.removeListener('upgrade', onUpgrade),
    closeAll: () => registry.closeAll(),
    activeCount: () => registry.activeCount(),
  };
  return handle;
}

module.exports = {
  STREAM_WS_PATH,
  STREAM_AUTH_TIMEOUT_MS,
  STREAM_BRIDGE_CONNECT_TIMEOUT_MS,
  STREAM_CLOSE_TIMEOUT_MS,
  FAIL_UNAUTHORIZED,
  FAIL_UNAVAILABLE,
  FAIL_NOT_RUNNING,
  normalizeConfiguredOrigin,
  createOriginPolicy,
  checkGatewayOrigin,
  isPrivateLanIpv4,
  createStreamRegistry,
  attachStreamGateway,
};
