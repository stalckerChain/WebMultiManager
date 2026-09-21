import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import net from 'net';

const { createProvisioner } = require('../../src/provisioner/service.js');
const { validateRequest } = require('../../src/provisioner/protocol.js');
const { callProvisioner } = require('../../src/control-plane/provisioner-client.js');

/**
 * Fake Docker Engine speaking HTTP over a Unix socket. Records created
 * container bodies so tests can assert the server-owned hardening contract.
 */
function startFakeDocker() {
  const state = {
    containers: new Map(), // name -> { info, config }
    volumes: new Set(),
    networks: new Set(['bridge']),
    containerBodies: [],
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname.replace(/^\/v1\.44/, '');
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const json = body ? JSON.parse(body) : undefined;
      const send = (status, obj) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(obj === undefined ? '' : JSON.stringify(obj));
      };
      // Volumes
      if (req.method === 'GET' && p.startsWith('/volumes/')) {
        const name = decodeURIComponent(p.slice('/volumes/'.length));
        if (state.volumes.has(name)) return send(200, { Name: name, Labels: { 'webmm.managed-by': 'webmm-provisioner' } });
        return send(404, { message: 'no such volume' });
      }
      if (req.method === 'POST' && p === '/volumes/create') {
        state.volumes.add(json.Name);
        return send(201, { Name: json.Name });
      }
      if (req.method === 'DELETE' && p.startsWith('/volumes/')) {
        state.volumes.delete(decodeURIComponent(p.slice('/volumes/'.length)));
        return send(204);
      }
      // Networks
      if (req.method === 'GET' && p.startsWith('/networks/')) {
        const name = decodeURIComponent(p.slice('/networks/'.length));
        if (state.networks.has(name)) return send(200, { Name: name, Labels: { 'webmm.managed-by': 'webmm-provisioner' } });
        return send(404, { message: 'no such network' });
      }
      if (req.method === 'POST' && p === '/networks/create') {
        state.networks.add(json.Name);
        return send(201, { Id: 'net-id' });
      }
      if (req.method === 'DELETE' && p.startsWith('/networks/')) {
        state.networks.delete(decodeURIComponent(p.slice('/networks/'.length)));
        return send(204);
      }
      // Container inspect
      if (req.method === 'GET' && p.startsWith('/containers/') && p.endsWith('/json')) {
        const name = decodeURIComponent(p.slice('/containers/'.length, -'/json'.length));
        const entry = state.containers.get(name);
        if (!entry) return send(404, { message: 'No such container' });
        return send(200, entry.info);
      }
      // Container list (reconcile filter path)
      if (req.method === 'GET' && p === '/containers/json') {
        const out = [];
        for (const [name, entry] of state.containers) {
          out.push({ Id: `id-${name}`, Names: [`/${name}`], State: entry.info.State.Running ? 'running' : 'exited', Labels: entry.info.Config.Labels });
        }
        return send(200, out);
      }
      // Container create
      if (req.method === 'POST' && p === '/containers/create') {
        const name = url.searchParams.get('name');
        state.containerBodies.push(json);
        const info = {
          Id: `id-${name}`,
          Name: name,
          Config: { Labels: json.Labels || {}, Env: json.Env || [] },
          State: { Running: false, Status: 'created', ExitCode: 0 },
          HostConfig: json.HostConfig || {},
        };
        state.containers.set(name, { info, config: json });
        return send(201, { Id: `id-${name}` });
      }
      // Start/stop/remove
      const m = p.match(/^\/containers\/([^/]+)\/(start|stop)$/);
      if (req.method === 'POST' && m) {
        const entry = state.containers.get(decodeURIComponent(m[1]));
        if (!entry) return send(404, { message: 'No such container' });
        entry.info.State.Running = m[2] === 'start';
        entry.info.State.Status = m[2] === 'start' ? 'running' : 'exited';
        return send(204);
      }
      if (req.method === 'DELETE' && p.startsWith('/containers/')) {
        state.containers.delete(decodeURIComponent(p.slice('/containers/'.length).split('?')[0]));
        return send(204);
      }
      return send(404, { message: `unhandled ${req.method} ${p}` });
    });
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-fakedocker-'));
  const sock = path.join(dir, 'docker.sock');
  return new Promise((resolve) => {
    server.listen(sock, () => resolve({ server, sock, dir, state }));
  });
}

let fake;
let provDir;
let provSock;

beforeEach(async () => {
  fake = await startFakeDocker();
  provDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-prov-'));
  provSock = path.join(provDir, 'provisioner.sock');
  process.env.WEBMM_AUTOMATION_ROOT = path.resolve('automation');
  delete process.env.WEBMM_CONFIG_ROOT;
});

afterEach(async () => {
  await new Promise((r) => fake.server.close(r));
  try { fs.rmSync(fake.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  try { fs.rmSync(provDir, { recursive: true, force: true }); } catch { /* ignore */ }
  delete process.env.WEBMM_AUTOMATION_ROOT;
});

describe('provisioner service (fake Docker Engine)', () => {
  const USER_A = 'a'.repeat(32);
  const USER_B = 'b'.repeat(32);

  it('ensure is idempotent and concurrency-safe: one container per user', async () => {
    const prov = createProvisioner({ dockerSocket: fake.sock, provisionerSocket: provSock, authToken: 'test-token-12345678' });
    await prov.start();
    const call = (method, params) => callProvisioner({ socketPath: provSock, authToken: 'test-token-12345678', method, params });
    const [r1, r2] = await Promise.all([
      call('ensureRuntime', { userId: USER_A }),
      call('ensureRuntime', { userId: USER_A }),
    ]);
    expect(r1.runtimeId).toBe(r2.runtimeId);
    expect(fake.state.containers.size).toBe(1);
    expect(fake.state.volumes.size).toBe(2);
    expect(fake.state.networks.has('webmm-net-' + r1.runtimeId.slice(3))).toBe(true);
  });

  it('server-owned hardening contract on created containers', async () => {
    const prov = createProvisioner({ dockerSocket: fake.sock, provisionerSocket: provSock, authToken: 'test-token-12345678' });
    await prov.start();
    const call = (method, params) => callProvisioner({ socketPath: provSock, authToken: 'test-token-12345678', method, params });
    await call('ensureRuntime', { userId: USER_A });
    expect(fake.state.containerBodies).toHaveLength(1);
    const body = fake.state.containerBodies[0];
    expect(body.User).toBe('10001');
    expect(body.HostConfig.ReadonlyRootfs).toBe(true);
    expect(body.HostConfig.CapDrop).toEqual(['ALL']);
    expect(body.HostConfig.Privileged).toBe(false);
    expect(body.HostConfig.SecurityOpt.join(' ')).toContain('no-new-privileges:true');
    expect(body.HostConfig.SecurityOpt.join(' ').length).toBeGreaterThan(100); // embedded seccomp profile, not a path
    const exposed = JSON.stringify(body);
    expect(exposed).not.toMatch(/docker\.sock/i);
    expect(body.HostConfig.PortBindings || {}).toEqual({});
    expect(body.HostConfig.NetworkMode).toMatch(/^webmm-net-/);
    // Labels identify the user runtime; Binds mount only approved roots.
    expect(body.Labels['webmm.managed-by']).toBe('webmm-provisioner');
    expect(body.Labels['webmm.user-id']).toBe(USER_A);
    for (const bind of body.HostConfig.Binds) {
      expect(bind).not.toContain('/var/run/docker.sock');
    }
    expect(body.HostConfig.Binds.some((b) => b.endsWith(':/automation:ro'))).toBe(true);
    // Env carries no secrets/tokens.
    expect(JSON.stringify(body.Env)).not.toMatch(/TOKEN|SECRET|PASSWORD/i);
  });

  it('two users get distinct resources; remove is idempotent and scoped', async () => {
    const prov = createProvisioner({ dockerSocket: fake.sock, provisionerSocket: provSock, authToken: 'test-token-12345678' });
    await prov.start();
    const call = (method, params) => callProvisioner({ socketPath: provSock, authToken: 'test-token-12345678', method, params });
    const a = await call('ensureRuntime', { userId: USER_A });
    const b = await call('ensureRuntime', { userId: USER_B });
    expect(a.runtimeId).not.toBe(b.runtimeId);
    expect(fake.state.containers.size).toBe(2);
    expect(fake.state.volumes.size).toBe(4);
    const before = new Set(fake.state.volumes);
    await call('removeRuntime', { userId: USER_A });
    await call('removeRuntime', { userId: USER_A }); // idempotent
    expect(fake.state.containers.size).toBe(1);
    // Only A's volumes removed; B's pair intact.
    expect(fake.state.volumes.size).toBe(2);
    for (const v of fake.state.volumes) expect(before.has(v)).toBe(true);
    const status = await call('getRuntimeStatus', { userId: USER_A });
    expect(status.state).toBe('absent');
  });

  it('rejects bad credentials, invalid userId and unknown Docker params over the socket', async () => {
    const prov = createProvisioner({ dockerSocket: fake.sock, provisionerSocket: provSock, authToken: 'test-token-12345678' });
    await prov.start();
    // Wrong token.
    await expect(callProvisioner({ socketPath: provSock, authToken: 'wrong-token-xxxxxxxx', method: 'getRuntimeStatus', params: { userId: USER_A } }))
      .rejects.toMatchObject({ code: expect.any(String) });
    // Invalid userId reaches INVALID_USER_ID, creates nothing.
    await expect(callProvisioner({ socketPath: provSock, authToken: 'test-token-12345678', method: 'ensureRuntime', params: { userId: '../../evil' } }))
      .rejects.toMatchObject({ code: 'INVALID_USER_ID' });
    expect(fake.state.containers.size).toBe(0);
    // Raw frame with smuggled Docker field fails closed.
    const raw = await new Promise((resolve) => {
      const s = net.createConnection({ path: provSock });
      s.setEncoding('utf8');
      let buf = '';
      s.on('data', (c) => {
        buf += c;
        if (buf.includes('\n')) { s.end(); resolve(JSON.parse(buf.trim())); }
      });
      s.on('connect', () => s.write(`${JSON.stringify({ v: 1, method: 'ensureRuntime', params: { userId: USER_A, image: 'evil:latest' }, id: 'x', authToken: 'test-token-12345678' })}\n`));
    });
    expect(raw.ok).toBe(false);
    expect(fake.state.containers.size).toBe(0);
    expect(validateRequest({ v: 1, method: 'nope', params: {}, id: null }).ok).toBe(false);
  });
});
