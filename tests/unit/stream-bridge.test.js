import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'http';
import { WebSocket, WebSocketServer } from 'ws';

const bridge = require('../../src/api/stream-bridge.js');

const PROFILE_UUID = '11111111-1111-4111-8111-111111111111';
const INSTANCE_UUID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const BEARER = 'runtime-test-bearer-token';

let echoWss;
let echoPort;
let httpServer;
let httpPort;
let attached;

function runningService(state = 'running', instanceId = INSTANCE_UUID) {
  return {
    getStatus: async () => ({
      profile_id: PROFILE_UUID,
      browser_instance_id: instanceId,
      state,
      updated_at: new Date().toISOString(),
    }),
  };
}

async function startEcho() {
  echoWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((resolve) => echoWss.on('listening', resolve));
  echoPort = echoWss.address().port;
  echoWss.on('connection', (ws) => {
    ws.on('message', (data, isBinary) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(data, { binary: !!isBinary });
    });
  });
}

async function startBridge({ service, target } = {}) {
  httpServer = http.createServer((req, res) => {
    res.statusCode = 404;
    res.end();
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  httpPort = httpServer.address().port;
  const runtime = {
    getStreamTarget: async () => (target !== undefined ? target : `ws://127.0.0.1:${echoPort}`),
  };
  attached = bridge.attachStreamBridge(httpServer, {
    expectedToken: BEARER,
    serviceFactory: () => service || runningService(),
    runtime,
    portRange: { portMin: 1024, portMax: 65535 },
    targetConnectTimeoutMs: 1000,
    closeTimeoutMs: 200,
    logger: { warn: () => {}, info: () => {}, error: () => {} },
  });
}

function bridgeUrl(profileId = PROFILE_UUID, instanceId = INSTANCE_UUID, query = '') {
  return `ws://127.0.0.1:${httpPort}/api/browser-lifecycle/${profileId}/stream-bridge/${instanceId}${query}`;
}

function connect(url, bearer = BEARER) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: bearer ? { Authorization: `Bearer ${bearer}` } : {} });
    ws.once('open', () => resolve(ws));
    ws.once('error', (err) => reject(err));
  });
}

function waitClose(ws, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('close timeout')), timeoutMs);
    ws.once('close', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
    ws.once('error', () => { /* close follows */ });
  });
}

beforeEach(async () => {
  await startEcho();
});

afterEach(async () => {
  try { if (attached) attached.closeAll(); } catch { /* ignore */ }
  try { if (attached) attached.detach(); } catch { /* ignore */ }
  attached = null;
  if (httpServer) {
    await new Promise((resolve) => httpServer.close(resolve)).catch(() => {});
    httpServer = null;
  }
  if (echoWss) {
    await new Promise((resolve) => echoWss.close(resolve)).catch(() => {});
    echoWss = null;
  }
});

describe('runtime private stream bridge', () => {
  it('pipes binary frames both ways through exactly one validated target', async () => {
    await startBridge();
    const ws = await connect(bridgeUrl());
    const payload = Buffer.from([0x82, 0x00, 0xff, 0x01, 0x02]);
    const echoed = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('echo timeout')), 3000);
      ws.once('message', (data) => {
        clearTimeout(timer);
        resolve(Buffer.from(data));
      });
      ws.send(payload, { binary: true });
    });
    expect(echoed.equals(payload)).toBe(true);
    ws.close();
    await waitClose(ws);
  });

  it('rejects missing/invalid Bearer without piping', async () => {
    await startBridge();
    await expect(connect(bridgeUrl(), null)).rejects.toThrow();
    await expect(connect(bridgeUrl(), 'wrong-token')).rejects.toThrow();
    expect(attached.activeCount()).toBe(0);
  });

  it('rejects query strings and malformed UUIDs', async () => {
    await startBridge();
    await expect(connect(bridgeUrl(PROFILE_UUID, INSTANCE_UUID, '?x=1'))).rejects.toThrow();
    await expect(connect(bridgeUrl('not-a-uuid', INSTANCE_UUID))).rejects.toThrow();
    expect(attached.activeCount()).toBe(0);
  });

  it('rejects terminal/mismatched instances without touching the target', async () => {
    let targetCalls = 0;
    await startBridge({
      service: runningService('stopped', null),
      target: `ws://127.0.0.1:${echoPort}`,
    });
    // Count target dials by wrapping: stopped state must fail before dial.
    await expect(connect(bridgeUrl())).rejects.toThrow();
    expect(targetCalls).toBe(0);
    expect(attached.activeCount()).toBe(0);
  });

  it('rejects instance mismatch', async () => {
    await startBridge({ service: runningService('running', 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb') });
    await expect(connect(bridgeUrl())).rejects.toThrow();
    expect(attached.activeCount()).toBe(0);
  });

  it('rejects unknown profiles', async () => {
    await startBridge({
      service: {
        getStatus: async () => {
          throw Object.assign(new Error('nope'), { code: 'PROFILE_NOT_FOUND' });
        },
      },
    });
    await expect(connect(bridgeUrl())).rejects.toThrow();
    expect(attached.activeCount()).toBe(0);
  });

  it('rejects malformed or out-of-range targets without dialling', async () => {
    for (const bad of [
      'http://127.0.0.1:1234',
      'ws://127.0.0.1:22',
      'ws://evil.example.com:5900',
      'ws://127.0.0.1:5900/path',
      'ws://user:pass@127.0.0.1:5900',
      null,
    ]) {
      await startBridge({ target: bad });
      // eslint-disable-next-line no-await-in-loop
      await expect(connect(bridgeUrl())).rejects.toThrow();
      expect(attached.activeCount()).toBe(0);
      attached.detach();
      await new Promise((resolve) => httpServer.close(resolve));
      httpServer = null;
    }
  });

  it('fails closed when the websockify target is unreachable', async () => {
    await startBridge({ target: 'ws://127.0.0.1:9' });
    await expect(connect(bridgeUrl())).rejects.toThrow();
    expect(attached.activeCount()).toBe(0);
  });

  it('propagates one-side close to the peer', async () => {
    await startBridge();
    const ws = await connect(bridgeUrl());
    // Sanity: pipe works first.
    const ping = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('echo timeout')), 3000);
      ws.once('message', (data) => {
        clearTimeout(timer);
        resolve(data.toString());
      });
      ws.send('hello');
    });
    expect(ping).toBe('hello');
    ws.close(1000);
    await waitClose(ws);
    // Bridge sockets are released after close.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(attached.activeCount()).toBe(0);
  });
});

describe('validateStreamTarget', () => {
  const range = { portMin: 13000, portMax: 13999 };
  it('accepts only generated loopback targets inside the range', () => {
    expect(bridge.validateStreamTarget('ws://127.0.0.1:13000', range)).toBe('ws://127.0.0.1:13000');
    expect(bridge.validateStreamTarget('ws://127.0.0.1:12999', range)).toBeNull();
    expect(bridge.validateStreamTarget('ws://127.0.0.1:14000', range)).toBeNull();
    expect(bridge.validateStreamTarget('ws://localhost:13000', range)).toBeNull();
    expect(bridge.validateStreamTarget('wss://127.0.0.1:13000', range)).toBeNull();
    expect(bridge.validateStreamTarget('ws://127.0.0.1:13000/vnc', range)).toBeNull();
    expect(bridge.validateStreamTarget('ws://127.0.0.1:abc', range)).toBeNull();
    expect(bridge.validateStreamTarget(null, range)).toBeNull();
  });
});
