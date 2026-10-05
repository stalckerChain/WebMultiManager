import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { WebSocket, WebSocketServer } from 'ws';

const cpDb = require('../../src/control-plane/db.js');
const users = require('../../src/control-plane/users.js');
const registry = require('../../src/control-plane/registry.js');
const sessions = require('../../src/control-plane/sessions.js');
const tickets = require('../../src/control-plane/stream-tickets.js');
const gateway = require('../../src/control-plane/stream-gateway.js');

const PROFILE_UUID = '11111111-1111-4111-8111-111111111111';
const INSTANCE_UUID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const OTHER_INSTANCE = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';

let tmpDir;
let database;
let httpServer;
let httpPort;
let attached;
let bridgeWss;
let bridgePort;
let dialCalls;

async function startBridgeEcho() {
  bridgeWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((resolve) => bridgeWss.on('listening', resolve));
  bridgePort = bridgeWss.address().port;
  bridgeWss.on('connection', (ws) => {
    ws.on('message', (data, isBinary) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(data, { binary: !!isBinary });
    });
  });
}

function defaultDial() {
  return ({ profileId, browserInstanceId }) => {
    dialCalls += 1;
    lastDial = { profileId, browserInstanceId };
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${bridgePort}/bridge`);
      ws.once('open', () => resolve(ws));
      ws.once('error', reject);
    });
  };
}

let lastDial;

async function createRunningUser(login, password) {
  const created = users.createUser(database, { login, password });
  registry.ensureRow(database, created.userId);
  registry.setState(database, created.userId, 'running');
  const session = sessions.createSession(database, { userId: created.userId });
  return {
    userId: created.userId,
    cookie: `webmm_session=${session.rawId}`,
    sessionHash: sessions.sha256Hex(session.rawId),
  };
}

function makeTicket(user, overrides = {}) {
  return tickets.createStreamTicket(database, {
    userId: user.userId,
    sessionHash: user.sessionHash,
    profileId: PROFILE_UUID,
    browserInstanceId: INSTANCE_UUID,
    ...overrides,
  });
}

async function startGateway(overrides = {}) {
  httpServer = http.createServer((req, res) => {
    res.statusCode = 404;
    res.end();
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  httpPort = httpServer.address().port;
  attached = gateway.attachStreamGateway(httpServer, {
    publicOrigin: `http://127.0.0.1:${httpPort}`,
    devMode: true,
    db: database,
    resolveTarget: () => ({ bearerToken: 'rt-bearer', host: 'runtime-abc123def456' }),
    dialBridge: defaultDial(),
    authTimeoutMs: 2000,
    bridgeConnectTimeoutMs: 2000,
    closeTimeoutMs: 200,
    logger: { warn: () => {}, info: () => {}, error: () => {} },
    ...overrides,
  });
}

function streamUrl(path = '/api/v1/browser-stream') {
  return `ws://127.0.0.1:${httpPort}${path}`;
}

function connect({ protocol, cookie, origin }) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (origin) headers.Origin = origin;
    const ws = protocol === undefined
      ? new WebSocket(streamUrl(), { headers })
      : new WebSocket(streamUrl(), protocol, { headers });
    ws.once('open', () => resolve(ws));
    ws.once('error', (err) => reject(err));
  });
}

function connectRaw({ protocols, cookie, origin }) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (origin) headers.Origin = origin;
    const ws = new WebSocket(streamUrl(), protocols, { headers });
    ws.once('open', () => resolve(ws));
    ws.once('error', (err) => reject(err));
  });
}

function waitCloseReason(ws, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('close timeout')), timeoutMs);
    ws.once('close', (code, reason) => {
      clearTimeout(timer);
      resolve({ code, reason: reason.toString() });
    });
    ws.once('error', () => { /* close follows */ });
  });
}

async function waitForActive(count, timeoutMs = 5000) {
  const start = Date.now();
  for (;;) {
    if (attached.activeCount() >= count) return;
    if (Date.now() - start > timeoutMs) throw new Error(`active count timeout (want ${count})`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-gw-'));
  process.env.WEBMM_CP_DB_PATH = path.join(tmpDir, 'cp.db');
  database = cpDb.initControlPlaneDb();
  users.ensureBootstrapAdmin(database, {
    WEBMM_BOOTSTRAP_ADMIN_LOGIN: 'admin',
    WEBMM_BOOTSTRAP_ADMIN_PASSWORD: 'supersecure-password-1',
  });
  dialCalls = 0;
  lastDial = null;
  await startBridgeEcho();
});

afterEach(async () => {
  try { if (attached) attached.closeAll(); } catch { /* ignore */ }
  try { if (attached) attached.detach(); } catch { /* ignore */ }
  attached = null;
  if (httpServer) {
    try { httpServer.closeAllConnections(); } catch { /* ignore */ }
    await new Promise((resolve) => httpServer.close(resolve)).catch(() => {});
    httpServer = null;
  }
  if (bridgeWss) {
    try {
      for (const client of bridgeWss.clients) {
        try { client.terminate(); } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
    await new Promise((resolve) => bridgeWss.close(resolve)).catch(() => {});
    bridgeWss = null;
  }
  try { cpDb.closeControlPlaneDb(); } catch { /* ignore */ }
  delete process.env.WEBMM_CP_DB_PATH;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('public stream gateway handshake', () => {
  it('pipes frames end-to-end with server-derived routing only', async () => {
    await startGateway();
    const user = await createRunningUser('alice', 'alice-secure-pw-01');
    const ticket = makeTicket(user);
    const origin = `http://127.0.0.1:${httpPort}`;
    const ws = await connect({ protocol: tickets.protocolForToken(ticket.token), cookie: user.cookie, origin });
    expect(dialCalls).toBe(1);
    expect(lastDial).toEqual({ profileId: PROFILE_UUID, browserInstanceId: INSTANCE_UUID });
    const echoed = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('echo timeout')), 5000);
      ws.once('message', (data) => {
        clearTimeout(timer);
        resolve(data.toString());
      });
      ws.send('viewer-input');
    });
    expect(echoed).toBe('viewer-input');
    expect(attached.activeCount()).toBe(2);
    ws.close();
    await waitCloseReason(ws);
  });

  it('rejects missing/invalid protocols with STREAM_UNAUTHORIZED and no upstream contact', async () => {
    await startGateway();
    const user = await createRunningUser('alice', 'alice-secure-pw-01');
    const ticket = makeTicket(user);
    const origin = `http://127.0.0.1:${httpPort}`;
    const good = tickets.protocolForToken(ticket.token);
    const cases = [
      { protocol: undefined },
      { protocol: 'binary' },
      { protocol: 'webmm.stream.short' },
    ];
    for (const item of cases) {
      // eslint-disable-next-line no-await-in-loop
      const ws = await connect({ ...item, cookie: user.cookie, origin });
      // eslint-disable-next-line no-await-in-loop
      const closed = await waitCloseReason(ws);
      expect(closed.code).toBe(1008);
      expect(closed.reason).toBe('STREAM_UNAUTHORIZED');
    }
    // Several offered subprotocols are rejected the same way.
    const multi = await connectRaw({
      protocols: [good, 'binary'],
      cookie: user.cookie,
      origin,
    });
    const multiClosed = await waitCloseReason(multi);
    expect(multiClosed.code).toBe(1008);
    expect(multiClosed.reason).toBe('STREAM_UNAUTHORIZED');
    expect(dialCalls).toBe(0);
    // The valid ticket survives failed handshakes.
    const ws = await connect({ protocol: good, cookie: user.cookie, origin });
    expect(dialCalls).toBe(1);
    ws.close();
    await waitCloseReason(ws);
  });

  it('rejects bad Origin before session and runtime work', async () => {
    await startGateway();
    const user = await createRunningUser('alice', 'alice-secure-pw-01');
    const ticket = makeTicket(user);
    const ws = await connect({
      protocol: tickets.protocolForToken(ticket.token),
      cookie: user.cookie,
      origin: 'http://evil.example.com',
    });
    const closed = await waitCloseReason(ws);
    expect(closed.code).toBe(1008);
    expect(closed.reason).toBe('STREAM_UNAUTHORIZED');
    expect(dialCalls).toBe(0);
  });

  it('rejects unauthenticated sockets without upstream contact', async () => {
    await startGateway();
    const user = await createRunningUser('alice', 'alice-secure-pw-01');
    const ticket = makeTicket(user);
    const origin = `http://127.0.0.1:${httpPort}`;
    const ws = await connect({ protocol: tickets.protocolForToken(ticket.token), origin });
    const closed = await waitCloseReason(ws);
    expect(closed.code).toBe(1008);
    expect(closed.reason).toBe('STREAM_UNAUTHORIZED');
    expect(dialCalls).toBe(0);
  });

  it('tolerates a same-session handshake retry, still rejects cross-user use', async () => {
    await startGateway();
    const alice = await createRunningUser('alice', 'alice-secure-pw-01');
    const bob = await createRunningUser('bob', 'bob-secure-pw-01');
    const origin = `http://127.0.0.1:${httpPort}`;
    const ticket = makeTicket(alice);
    const first = await connect({ protocol: tickets.protocolForToken(ticket.token), cookie: alice.cookie, origin });
    expect(dialCalls).toBe(1);
    first.close();
    await waitCloseReason(first);
    // Transparent retry of the identical upgrade by the same session (e.g.
    // the browser resends the handshake when the first TCP attempt dies):
    // succeeds within the grace window instead of stranding the viewer.
    const replay = await connect({ protocol: tickets.protocolForToken(ticket.token), cookie: alice.cookie, origin });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(replay.readyState).toBe(WebSocket.OPEN);
    replay.close();
    await waitCloseReason(replay);
    // Another user's ticket presented on Alice's session.
    const bobTicket = makeTicket(bob);
    const cross = await connect({ protocol: tickets.protocolForToken(bobTicket.token), cookie: alice.cookie, origin });
    const crossClosed = await waitCloseReason(cross);
    expect(crossClosed).toEqual({ code: 1008, reason: 'STREAM_UNAUTHORIZED' });
    expect(dialCalls).toBe(2);
  });

  it('reports BROWSER_NOT_RUNNING for a non-running registry without upstream contact', async () => {
    await startGateway();
    const created = users.createUser(database, { login: 'carol', password: 'carol-secure-pw-01' });
    registry.ensureRow(database, created.userId);
    registry.setState(database, created.userId, 'starting');
    const session = sessions.createSession(database, { userId: created.userId });
    const user = {
      userId: created.userId,
      cookie: `webmm_session=${session.rawId}`,
      sessionHash: sessions.sha256Hex(session.rawId),
    };
    const ticket = makeTicket(user);
    const ws = await connect({
      protocol: tickets.protocolForToken(ticket.token),
      cookie: user.cookie,
      origin: `http://127.0.0.1:${httpPort}`,
    });
    const closed = await waitCloseReason(ws);
    expect(closed).toEqual({ code: 1008, reason: 'BROWSER_NOT_RUNNING' });
    expect(dialCalls).toBe(0);
  });

  it('reports STREAM_UNAVAILABLE when the private bridge is down', async () => {
    await startGateway({
      dialBridge: () => Promise.reject(new Error('no runtime')),
    });
    const user = await createRunningUser('alice', 'alice-secure-pw-01');
    const ticket = makeTicket(user);
    const ws = await connect({
      protocol: tickets.protocolForToken(ticket.token),
      cookie: user.cookie,
      origin: `http://127.0.0.1:${httpPort}`,
    });
    const closed = await waitCloseReason(ws);
    expect(closed).toEqual({ code: 1008, reason: 'STREAM_UNAVAILABLE' });
  });

  it('closes only the stopped instance streams and only the logout session streams', async () => {
    await startGateway();
    const alice = await createRunningUser('alice', 'alice-secure-pw-01');
    const bob = await createRunningUser('bob', 'bob-secure-pw-01');
    const origin = `http://127.0.0.1:${httpPort}`;
    const tA1 = makeTicket(alice);
    const tA2 = tickets.createStreamTicket(database, {
      userId: alice.userId,
      sessionHash: alice.sessionHash,
      profileId: PROFILE_UUID,
      browserInstanceId: OTHER_INSTANCE,
    });
    const tB = makeTicket(bob);
    const wsA1 = await connect({ protocol: tickets.protocolForToken(tA1.token), cookie: alice.cookie, origin });
    const wsA2 = await connect({ protocol: tickets.protocolForToken(tA2.token), cookie: alice.cookie, origin });
    const wsB = await connect({ protocol: tickets.protocolForToken(tB.token), cookie: bob.cookie, origin });
    expect(dialCalls).toBe(3);
    // Server-side tracking lags client `open` (bridge dial still in flight):
    // wait for all six sockets before the scoped close.
    await waitForActive(6);
    // Register close waits before issuing the scoped close: Node can finish
    // a local close handshake in the same turn.
    const a1Closed = waitCloseReason(wsA1);
    const bClosed = waitCloseReason(wsB);
    attached.registry.closeInstance({ browserInstanceId: INSTANCE_UUID });
    expect(await a1Closed).toEqual({ code: 1000, reason: '' });
    expect(await bClosed).toEqual({ code: 1000, reason: '' });
    // wsA2 (other instance) survives the scoped close.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(wsA2.readyState).toBe(WebSocket.OPEN);
    const a2Closed = waitCloseReason(wsA2);
    attached.registry.closeSession(alice.sessionHash);
    expect(await a2Closed).toEqual({ code: 1000, reason: '' });
  });

  it('rate-limits upgrade bursts per session', async () => {
    await startGateway({ rateLimitMax: 2 });
    const user = await createRunningUser('alice', 'alice-secure-pw-01');
    const origin = `http://127.0.0.1:${httpPort}`;
    const results = [];
    for (let i = 0; i < 3; i += 1) {
      const ticket = makeTicket(user);
      // eslint-disable-next-line no-await-in-loop
      const ws = await connect({ protocol: tickets.protocolForToken(ticket.token), cookie: user.cookie, origin });
      // eslint-disable-next-line no-await-in-loop
      const closed = await Promise.race([
        waitCloseReason(ws).then((c) => ({ closed: true, ...c })),
        new Promise((resolve) => setTimeout(() => resolve({ closed: false }), 500)),
      ]);
      results.push(closed);
      try { ws.close(); } catch { /* ignore */ }
    }
    expect(results[0].closed).toBe(false);
    expect(results[1].closed).toBe(false);
    expect(results[2]).toEqual({ closed: true, code: 1008, reason: 'STREAM_UNAVAILABLE' });
  });

  it('requires one exact HTTPS production origin or explicit loopback development origin', () => {
    for (const invalid of [undefined, '', '*', 'https://*.example.com', 'http://app.example.com', 'https://app.example.com/path', 'https://app.example.com,https://other.example.com']) {
      expect(() => gateway.createOriginPolicy({ publicOrigin: invalid })).toThrow();
    }
    expect(gateway.createOriginPolicy({ publicOrigin: 'https://app.example.com/' })).toEqual({ origin: 'https://app.example.com' });
    expect(() => gateway.createOriginPolicy({ publicOrigin: 'http://localhost:3101' })).toThrow();
    expect(gateway.createOriginPolicy({ publicOrigin: 'http://localhost:3101', devMode: true })).toEqual({ origin: 'http://localhost:3101' });
    // Trusted-LAN development HTTP (RFC 1918) is allowed only in devMode.
    expect(gateway.createOriginPolicy({ publicOrigin: 'http://10.0.0.13:5173', devMode: true })).toEqual({ origin: 'http://10.0.0.13:5173' });
    expect(gateway.createOriginPolicy({ publicOrigin: 'http://192.168.1.10:5173', devMode: true })).toEqual({ origin: 'http://192.168.1.10:5173' });
    expect(gateway.createOriginPolicy({ publicOrigin: 'http://172.16.5.4:5173', devMode: true })).toEqual({ origin: 'http://172.16.5.4:5173' });
    expect(() => gateway.createOriginPolicy({ publicOrigin: 'http://10.0.0.13:5173' })).toThrow();
    expect(() => gateway.createOriginPolicy({ publicOrigin: 'http://11.0.0.1:5173', devMode: true })).toThrow();
    expect(() => gateway.createOriginPolicy({ publicOrigin: 'http://10.0.0.999:5173', devMode: true })).toThrow();
  });

  it('enforces a configured public origin exactly', async () => {
    await startGateway({ publicOrigin: 'https://app.example.com' });
    const user = await createRunningUser('alice', 'alice-secure-pw-01');
    const t1 = makeTicket(user);
    // Browser Host never equals the configured origin host here: rejected.
    const ws = await connect({
      protocol: tickets.protocolForToken(t1.token),
      cookie: user.cookie,
      origin: 'https://app.example.com',
    });
    const closed = await waitCloseReason(ws);
    expect(closed.code).toBe(1008);
    expect(dialCalls).toBe(0);
  });

  it('actively rejects foreign, query-bearing, and malformed upgrades before gateway work', async () => {
    await startGateway();
    const rawUpgrade = (requestPath) => new Promise((resolve, reject) => {
      const socket = require('net').connect(httpPort, '127.0.0.1');
      let response = '';
      socket.setTimeout(2000);
      socket.on('connect', () => socket.write(`GET ${requestPath} HTTP/1.1\r\nHost: 127.0.0.1:${httpPort}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`));
      socket.on('data', (chunk) => { response += chunk.toString(); });
      socket.on('close', () => resolve(response));
      socket.on('timeout', () => reject(new Error('foreign upgrade socket retained')));
      socket.on('error', reject);
    });
    for (const requestPath of ['/wrong', '/api/v1/browser-stream?x=1', '%%%']) {
      // eslint-disable-next-line no-await-in-loop
      await expect(rawUpgrade(requestPath)).resolves.toMatch(/^HTTP\/1\.1 (404 Not Found|400 Bad Request)\r\nConnection: close\r\n/);
    }
    expect(dialCalls).toBe(0);
    expect(attached.activeCount()).toBe(0);
  });
});
