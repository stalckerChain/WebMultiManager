'use strict';

/**
 * Private runtime stream bridge (WMM-20260925-02 §4.4).
 *
 * Control plane NEVER dials `getStreamTarget()` directly: the websockify
 * target is runtime loopback. This module attaches a private-only WebSocket
 * upgrade route to the runtime HTTP server:
 *
 *   GET /api/browser-lifecycle/:profileId/stream-bridge/:browserInstanceId
 *
 * It is NOT public API (never in GUI/docs) and requires the same derived
 * runtime Bearer that guards the narrow lifecycle adapter. The handler:
 * accepts no query/redirect/foreign headers, validates both UUIDs, proves
 * profile-instance ownership + running state through lifecycle-owned state,
 * then calls `runtime.getStreamTarget()` and validates the returned target
 * (only generated `ws://127.0.0.1` inside the allowed runtime port range,
 * no credentials, no client-controlled path). Exactly one runtime-local
 * WebSocket to websockify is opened and binary/control frames are piped
 * both ways with bounded close/error cleanup.
 *
 * Pre-WebSocket failures are plain HTTP statuses with an empty body (no
 * JSON, no endpoint, no token): 401 bad Bearer, 400 bad input/query,
 * 404 unknown profile / not running / instance mismatch, 503 target
 * unavailable. Generic HTTP proxying, CONNECT, wildcard routes and
 * forwarding of user host/port/path/headers/subprotocols are forbidden:
 * only this literal path shape is handled, everything else is ignored.
 */

const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

const PROFILE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BRIDGE_PATH_RE = /^\/api\/browser-lifecycle\/([^/]+)\/stream-bridge\/([^/]+)$/;
// Generated targets only: `ws://127.0.0.1:<port>` with no userinfo/path.
const LOOPBACK_TARGET_RE = /^ws:\/\/127\.0\.0\.1:(\d+)$/;
const TARGET_CONNECT_TIMEOUT_MS = 5000;
const BRIDGE_CLOSE_TIMEOUT_MS = 5000;

function getLogger(deps) {
  if (deps && deps.logger) return deps.logger;
  try { return require('../logger').logger; } catch { return console; }
}

function getExpectedToken(deps) {
  if (deps && typeof deps.expectedToken === 'string') return deps.expectedToken;
  try { return require('./auth').getToken(); } catch { return null; }
}

function checkBearer(req, expected) {
  const header = req.headers && req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ') || !expected) return false;
  const actual = header.slice(7);
  if (actual.length !== expected.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(actual, 'utf8'), Buffer.from(expected, 'utf8'));
  } catch {
    return false;
  }
}

function serviceForReq(deps) {
  if (deps && typeof deps.serviceFactory === 'function') return deps.serviceFactory();
  return require('../browser-composition').createBrowserLifecycleService();
}

function runtimeForReq(deps) {
  if (deps && deps.runtime) return deps.runtime;
  return require('../runtime').getBrowserRuntime();
}

function portRange(deps) {
  if (deps && deps.portRange) return deps.portRange;
  try {
    const { resolveLocalXvfbConfig } = require('../runtime/local-xvfb-config');
    const config = resolveLocalXvfbConfig();
    return { portMin: config.portMin, portMax: config.portMax };
  } catch {
    return { portMin: 1024, portMax: 65535 };
  }
}

/**
 * Validate a runtime-returned stream target. Only the generated loopback
 * form inside the deployment port range is dialled.
 * @returns {string|null} validated target or null
 */
function validateStreamTarget(target, range) {
  if (typeof target !== 'string') return null;
  const m = LOOPBACK_TARGET_RE.exec(target.trim());
  if (!m) return null;
  const port = Number.parseInt(m[1], 10);
  if (!Number.isInteger(port) || port < range.portMin || port > range.portMax) return null;
  return `ws://127.0.0.1:${port}`;
}

function failUpgrade(socket, status) {
  try {
    socket.write(`HTTP/1.1 ${status} Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch { /* ignore */ }
  try { socket.destroy(); } catch { /* ignore */ }
}

/**
 * Pipe data + control frames between two open WebSockets. Any close/error
 * closes the peer with a bounded terminator; no buffering beyond `ws`
 * defaults, no logging of frame contents.
 */
function pipeSockets(a, b, { closeTimeoutMs = BRIDGE_CLOSE_TIMEOUT_MS, WebSocketImpl = WebSocket } = {}) {
  let closed = false;
  let timer = null;
  const isClosed = (s) => {
    try {
      return s.readyState === WebSocketImpl.CLOSED;
    } catch {
      return true;
    }
  };
  const bothClosed = () => isClosed(a) && isClosed(b);
  const terminateBoth = () => {
    for (const s of [a, b]) {
      try { s.terminate(); } catch { /* ignore */ }
    }
  };
  const closeBoth = (code) => {
    if (closed) return;
    closed = true;
    const safeCode = Number.isInteger(code) && code >= 1000 && code <= 4999 ? code : 1000;
    // Never terminate a peer with a close handshake in flight: only OPEN
    // sockets get a close frame here; the bounded timer below terminates
    // strays that never settle.
    for (const s of [a, b]) {
      try {
        if (s.readyState === WebSocketImpl.OPEN) s.close(safeCode);
      } catch { /* ignore */ }
    }
    timer = setTimeout(() => {
      if (!bothClosed()) terminateBoth();
    }, closeTimeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  };
  const forward = (from, to) => {
    from.on('message', (data, isBinary) => {
      try {
        if (to.readyState === WebSocketImpl.OPEN) to.send(data, { binary: !!isBinary });
      } catch { /* peer closing; close path handles it */ }
    });
    from.on('ping', (data) => { try { to.ping(data); } catch { /* ignore */ } });
    from.on('pong', (data) => { try { to.pong(data); } catch { /* ignore */ } });
  };
  forward(a, b);
  forward(b, a);
  a.on('close', (code) => closeBoth(code));
  b.on('close', (code) => closeBoth(code));
  a.on('error', () => closeBoth(1011));
  b.on('error', () => closeBoth(1011));
  // Clear the stray-terminator only once both peers fully closed; a single
  // close must not disarm the bound for a stuck peer.
  const maybeClearTimer = () => {
    if (bothClosed() && timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  a.on('close', maybeClearTimer);
  b.on('close', maybeClearTimer);
}

/**
 * Buffered half-pipe for the viewer socket. Frames that arrive between the
 * 101 upgrade and the upstream dial completion are queued (bounded) instead
 * of being dropped: VNC clients transmit immediately after `open` while the
 * loopback dial still takes milliseconds. Overflow fails closed.
 */
const MAX_EARLY_QUEUE = 256;

function createBufferedPipe(viewerWs, { closeTimeoutMs = BRIDGE_CLOSE_TIMEOUT_MS, WebSocketImpl = WebSocket } = {}) {
  const queue = [];
  let peer = null;
  let dead = false;

  function peerOpen() {
    return peer && peer.readyState === WebSocketImpl.OPEN;
  }

  function onMessage(data, isBinary) {
    if (dead) return;
    if (peerOpen()) {
      try { peer.send(data, { binary: !!isBinary }); } catch { /* peer closing */ }
      return;
    }
    if (queue.length >= MAX_EARLY_QUEUE) {
      abort(1011);
      return;
    }
    queue.push({ type: 'message', data, isBinary: !!isBinary });
  }

  function onPing(data) {
    if (dead) return;
    if (peerOpen()) {
      try { peer.ping(data); } catch { /* ignore */ }
      return;
    }
    if (queue.length < MAX_EARLY_QUEUE) queue.push({ type: 'ping', data });
  }

  function onPong(data) {
    if (dead) return;
    if (peerOpen()) {
      try { peer.pong(data); } catch { /* ignore */ }
      return;
    }
    if (queue.length < MAX_EARLY_QUEUE) queue.push({ type: 'pong', data });
  }

  function onEarlyClose(code) {
    dead = true;
    queue.length = 0;
    detach();
    if (peer) {
      try {
        if (peer.readyState === WebSocketImpl.OPEN) peer.close(Number.isInteger(code) ? code : 1000);
        else { try { peer.terminate(); } catch { /* ignore */ } }
      } catch { /* ignore */ }
    }
  }

  function onEarlyError() {
    onEarlyClose(1011);
  }

  function detach() {
    viewerWs.removeListener('message', onMessage);
    viewerWs.removeListener('ping', onPing);
    viewerWs.removeListener('pong', onPong);
    viewerWs.removeListener('close', onEarlyClose);
    viewerWs.removeListener('error', onEarlyError);
  }

  viewerWs.on('message', onMessage);
  viewerWs.on('ping', onPing);
  viewerWs.on('pong', onPong);
  viewerWs.on('close', onEarlyClose);
  viewerWs.on('error', onEarlyError);

  function abort(code) {
    if (dead) return;
    dead = true;
    queue.length = 0;
    detach();
    try {
      if (viewerWs.readyState === WebSocketImpl.OPEN) viewerWs.close(code || 1011);
      else { try { viewerWs.terminate(); } catch { /* ignore */ } }
    } catch { /* ignore */ }
  }

  function attach(upstreamWs) {
    if (dead) {
      try { upstreamWs.close(1000); } catch { /* ignore */ }
      return;
    }
    peer = upstreamWs;
    detach();
    // Flush in arrival order before full-duplex piping takes over.
    for (const item of queue) {
      try {
        if (upstreamWs.readyState !== WebSocketImpl.OPEN) break;
        if (item.type === 'message') upstreamWs.send(item.data, { binary: !!item.isBinary });
        else if (item.type === 'ping') upstreamWs.ping(item.data);
        else upstreamWs.pong(item.data);
      } catch { break; }
    }
    queue.length = 0;
    pipeSockets(viewerWs, upstreamWs, { closeTimeoutMs, WebSocketImpl });
  }

  return { attach, abort };
}

/**
 * Attach the private bridge upgrade handler to a runtime HTTP server.
 * @returns {{detach: Function, closeAll: Function, activeCount: Function}}
 */
const attachedBridges = new Set();

/**
 * Close every attached bridge socket (runtime shutdown path). Best effort,
 * never throws; entries clear themselves on detach.
 */
function closeAllStreamBridges() {
  for (const handle of Array.from(attachedBridges)) {
    try { handle.closeAll(); } catch { /* ignore */ }
  }
}

/**
 * WMM-20261216-01: total open stream-bridge sockets across every attached
 * bridge (TS §23.3 stream connections). Best effort — a handle that throws
 * during read contributes nothing rather than failing the snapshot.
 */
function activeStreamBridgeCount() {
  let total = 0;
  for (const handle of Array.from(attachedBridges)) {
    try { total += handle.activeCount() || 0; } catch { /* ignore */ }
  }
  return total;
}

function attachStreamBridge(server, deps = {}) {
  const logger = getLogger(deps);
  const WebSocketClient = deps.WebSocketClient || WebSocket;
  const targetTimeoutMs = deps.targetConnectTimeoutMs || TARGET_CONNECT_TIMEOUT_MS;
  const closeTimeoutMs = deps.closeTimeoutMs || BRIDGE_CLOSE_TIMEOUT_MS;
  const range = portRange(deps);
  const wss = new WebSocketServer({ noServer: true });
  const active = new Set();

  function track(ws) {
    active.add(ws);
    const drop = () => { active.delete(ws); };
    ws.on('close', drop);
    ws.on('error', drop);
  }

  function closeAll() {
    for (const ws of Array.from(active)) {
      try {
        if (ws.readyState === WebSocket.OPEN) ws.close(1001);
        else { try { ws.terminate(); } catch { /* ignore */ } }
      } catch { /* ignore */ }
    }
    active.clear();
  }

  async function handleBridge(req, socket) {
    // No query, no redirect, no foreign headers are honoured: only the
    // literal path shape and the Bearer credential are read.
    let pathname;
    try {
      const parsed = new URL(req.url, 'http://127.0.0.1');
      if (parsed.search && parsed.search.length > 0) {
        failUpgrade(socket, 400);
        return;
      }
      pathname = parsed.pathname;
    } catch {
      failUpgrade(socket, 400);
      return;
    }
    const m = BRIDGE_PATH_RE.exec(pathname);
    if (!m) {
      failUpgrade(socket, 404);
      return;
    }
    const profileId = String(m[1]).toLowerCase();
    const browserInstanceId = String(m[2]).toLowerCase();
    if (!PROFILE_ID_RE.test(profileId) || !PROFILE_ID_RE.test(browserInstanceId)) {
      failUpgrade(socket, 400);
      return;
    }
    if (!checkBearer(req, getExpectedToken(deps))) {
      failUpgrade(socket, 401);
      return;
    }
    // Prove ownership + running state through lifecycle-owned state. The
    // bridge never trusts path parameters alone.
    let statusResult;
    try {
      statusResult = await serviceForReq(deps).getStatus({ profileId });
    } catch (err) {
      if (err && (err.code === 'PROFILE_NOT_FOUND' || err.name === 'ProfileNotFoundError')) {
        failUpgrade(socket, 404);
        return;
      }
      failUpgrade(socket, 503);
      return;
    }
    if (!statusResult || statusResult.state !== 'running'
      || String(statusResult.browser_instance_id || '').toLowerCase() !== browserInstanceId) {
      failUpgrade(socket, 404);
      return;
    }
    let target;
    try {
      target = validateStreamTarget(await runtimeForReq(deps).getStreamTarget(browserInstanceId), range);
    } catch {
      target = null;
    }
    if (!target) {
      failUpgrade(socket, 503);
      return;
    }
    // Exactly one runtime-local WebSocket to the validated loopback target.
    // The public socket is accepted only after the target dial succeeds, so
    // a dead websockify never leaves a half-open viewer socket.
    let upstream;
    try {
      upstream = await new Promise((resolve, reject) => {
        let settled = false;
        let client;
        try {
          client = new WebSocketClient(target, { handshakeTimeout: targetTimeoutMs });
        } catch (err) {
          reject(err);
          return;
        }
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            try { client.terminate(); } catch { /* ignore */ }
            reject(new Error('target connect timeout'));
          }
        }, targetTimeoutMs);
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
      });
    } catch {
      logger.warn({ component: 'stream-bridge', reason: 'target unreachable' }, 'Stream target dial failed');
      failUpgrade(socket, 503);
      return;
    }
    wss.handleUpgrade(req, socket, Buffer.alloc(0), (ws) => {
      // Buffer-then-pipe: viewer frames sent between the 101 and this
      // callback are flushed in order instead of being dropped.
      const buffered = createBufferedPipe(ws, { closeTimeoutMs, WebSocketImpl: WebSocket });
      track(ws);
      track(upstream);
      buffered.attach(upstream);
      // Observability: open/close per bridge (profile/instance only, never
      // tokens or frame contents). The runtime side is otherwise silent.
      const openedAt = Date.now();
      logger.info({ component: 'stream-bridge', profileId, browserInstanceId }, 'Stream bridge open');
      ws.once('close', (code) => {
        logger.info({ component: 'stream-bridge', profileId, browserInstanceId, code: Number.isInteger(code) ? code : null, durationMs: Date.now() - openedAt }, 'Stream bridge close');
      });
    });
  }

  function onUpgrade(req, socket, _head) {
    let pathname = null;
    try {
      pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    } catch { /* not ours */ }
    if (!pathname || !BRIDGE_PATH_RE.test(pathname)) return;
    // The legacy /ws server ignores this path; consume head-less upgrades
    // here. `head` is expected empty for GET upgrades without body.
    handleBridge(req, socket).catch(() => failUpgrade(socket, 503));
  }

  server.on('upgrade', onUpgrade);
  const handle = {
    detach: () => {
      server.removeListener('upgrade', onUpgrade);
      attachedBridges.delete(handle);
    },
    closeAll,
    activeCount: () => active.size,
  };
  attachedBridges.add(handle);

  return handle;
}

module.exports = {
  BRIDGE_PATH_RE,
  TARGET_CONNECT_TIMEOUT_MS,
  BRIDGE_CLOSE_TIMEOUT_MS,
  validateStreamTarget,
  pipeSockets,
  createBufferedPipe,
  attachStreamBridge,
  closeAllStreamBridges,
  activeStreamBridgeCount,
};
