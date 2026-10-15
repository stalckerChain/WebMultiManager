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
    volumes: new Map(), // name -> labels (absent key = no volume)
    networks: new Map([['bridge', { Labels: {}, Containers: {} }]]), // name -> { Labels, Containers }
    containerBodies: [],
    calls: [], // mutating Docker calls in order: 'METHOD path'
    deleteApplyLateMs: null, // hang the DELETE response, apply deletion late (sluggish daemon)
    retainOnDelete: false, // DELETE succeeds but the container stays (stuck removal)
    failDeleteStatusOnce: null, // next container DELETE replies with this status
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
        if (state.volumes.has(name)) return send(200, { Name: name, Labels: state.volumes.get(name) });
        return send(404, { message: 'no such volume' });
      }
      if (req.method === 'POST' && p === '/volumes/create') {
        if (state.volumes.has(json.Name)) return send(409, { message: 'volume exists' });
        state.volumes.set(json.Name, json.Labels || {});
        return send(201, { Name: json.Name });
      }
      if (req.method === 'DELETE' && p.startsWith('/volumes/')) {
        state.calls.push(`DELETE ${p}`);
        state.volumes.delete(decodeURIComponent(p.slice('/volumes/'.length)));
        return send(204);
      }
      // Networks
      if (req.method === 'GET' && p.startsWith('/networks/') && !p.endsWith('/connect') && !p.endsWith('/disconnect')) {
        const name = decodeURIComponent(p.slice('/networks/'.length));
        if (state.networks.has(name)) {
          const entry = state.networks.get(name);
          return send(200, { Name: name, Labels: entry.Labels || entry || {}, Containers: entry.Containers || {} });
        }
        return send(404, { message: 'no such network' });
      }
      if (req.method === 'POST' && p === '/networks/create') {
        if (state.networks.has(json.Name)) return send(409, { message: 'network exists' });
        state.networks.set(json.Name, { Labels: json.Labels || {}, Containers: {} });
        return send(201, { Id: 'net-id' });
      }
      if (req.method === 'POST' && p.endsWith('/connect')) {
        const netName = decodeURIComponent(p.slice('/networks/'.length, -'/connect'.length));
        const entry = state.networks.get(netName);
        if (!entry) return send(404, { message: 'no such network' });
        entry.Containers = entry.Containers || {};
        const target = (json && json.Container) || '';
        const singleton = state.containers.get('webmm-control-plane');
        const memberId = singleton ? singleton.info.Id : `id-${target}`;
        if (entry.Containers[memberId]) return send(409, { message: 'already connected' });
        entry.Containers[memberId] = { Name: target };
        return send(200, {});
      }
      if (req.method === 'POST' && p.endsWith('/disconnect')) {
        const netName = decodeURIComponent(p.slice('/networks/'.length, -'/disconnect'.length));
        const entry = state.networks.get(netName);
        if (!entry) return send(404, { message: 'no such network' });
        const target = (json && json.Container) || '';
        const singleton = state.containers.get('webmm-control-plane');
        const memberId = singleton ? singleton.info.Id : `id-${target}`;
        if (entry.Containers) delete entry.Containers[memberId];
        return send(200, {});
      }
      if (req.method === 'DELETE' && p.startsWith('/networks/')) {
        state.calls.push(`DELETE ${p}`);
        state.networks.delete(decodeURIComponent(p.slice('/networks/'.length)));
        return send(204);
      }
      // Container list (reconcile filter path) must precede generic inspect:
      // `/containers/json` otherwise matches the inspect prefix.
      if (req.method === 'GET' && p === '/containers/json') {
        const out = [];
        for (const [name, entry] of state.containers) {
          out.push({ Id: `id-${name}`, Names: [`/${name}`], State: entry.info.State.Running ? 'running' : 'exited', Labels: entry.info.Config.Labels });
        }
        return send(200, out);
      }
      // Container inspect
      if (req.method === 'GET' && p.startsWith('/containers/') && p.endsWith('/json')) {
        const name = decodeURIComponent(p.slice('/containers/'.length, -'/json'.length));
        const entry = state.containers.get(name);
        if (!entry) return send(404, { message: 'No such container' });
        return send(200, entry.info);
      }
      // Container create
      if (req.method === 'POST' && p === '/containers/create') {
        const name = url.searchParams.get('name');
        if (state.containers.has(name)) return send(409, { message: 'name in use' });
        // Volume-init helper (chown) is harness scaffolding, not a runtime:
        // keep it out of the server-owned contract bodies.
        if (!(json.Labels && json.Labels['webmm.role'] === 'volume-init')) state.containerBodies.push(json);
        const info = {
          Id: `id-${name}`,
          Name: name,
          Config: { Labels: json.Labels || {}, Env: json.Env || [] },
          State: { Running: false, Status: 'created', ExitCode: 0 },
          HostConfig: json.HostConfig || {},
          NetworkSettings: { Networks: {} },
        };
        state.containers.set(name, { info, config: json });
        return send(201, { Id: `id-${name}` });
      }
      // Start/stop/remove
      const w = p.match(/^\/containers\/([^/]+)\/wait$/);
      if (req.method === 'POST' && w) {
        const entry = state.containers.get(decodeURIComponent(w[1]));
        if (!entry) return send(404, { message: 'No such container' });
        return send(200, { StatusCode: 0 });
      }
      const m = p.match(/^\/containers\/([^/]+)\/(start|stop)$/);
      if (req.method === 'POST' && m) {
        state.calls.push(`POST ${p}`);
        const entry = state.containers.get(decodeURIComponent(m[1]));
        if (!entry) return send(404, { message: 'No such container' });
        entry.info.State.Running = m[2] === 'start';
        entry.info.State.Status = m[2] === 'start' ? 'running' : 'exited';
        return send(204);
      }
      if (req.method === 'DELETE' && p.startsWith('/containers/')) {
        const cname = decodeURIComponent(p.slice('/containers/'.length).split('?')[0]);
        if (state.failDeleteStatusOnce) {
          const s = state.failDeleteStatusOnce;
          state.failDeleteStatusOnce = null;
          state.calls.push(`DELETE /containers/${cname}`);
          if (s === 404) state.containers.delete(cname); // already absent server-side
          return send(s, { message: 'injected delete status' });
        }
        state.calls.push(`DELETE /containers/${cname}`);
        if (state.retainOnDelete) return send(204);
        if (state.deleteApplyLateMs != null) {
          // Sluggish daemon: hang the response, apply the deletion late.
          // The late send lands after the client gave up; it only lets the
          // fake close cleanly in afterEach.
          const ms = state.deleteApplyLateMs;
          state.deleteApplyLateMs = null;
          setTimeout(() => { state.containers.delete(cname); try { send(204); } catch { /* client gone */ } }, ms);
          return;
        }
        state.containers.delete(cname);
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
let hostRoot;

beforeEach(async () => {
  fake = await startFakeDocker();
  provDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-prov-'));
  provSock = path.join(provDir, 'provisioner.sock');
  // Host-root layout (WMM-20261006-01): fresh tmp root with automation source.
  hostRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-hostroot-'));
  fs.mkdirSync(path.join(hostRoot, 'automation'), { recursive: true });
  process.env.WEBMM_HOST_ROOT = hostRoot;
  delete process.env.WEBMM_AUTOMATION_ROOT;
  delete process.env.WEBMM_CONFIG_ROOT;
  delete process.env.WEBMM_CP_INTERNAL_URL;
  process.env.WEBMM_RUNTIME_AUTH_KEY = 'provisioner-legacy-test-master-key-0123456789abcdef';
  // v1 gateway singleton required for ensure (WMM-20260922-01 §4.1).
  fake.state.containers.set('webmm-control-plane', {
    info: {
      Id: 'id-webmm-control-plane',
      Name: 'webmm-control-plane',
      Config: { Labels: { 'webmm.component': 'control-plane', 'webmm.managed-by': 'operator', 'webmm.gateway-contract': 'v1' }, Env: [] },
      State: { Running: true, Status: 'running', ExitCode: 0 },
      HostConfig: {},
    },
    config: {},
  });
});

afterEach(async () => {
  await new Promise((r) => fake.server.close(r));
  try { fs.rmSync(fake.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  try { fs.rmSync(provDir, { recursive: true, force: true }); } catch { /* ignore */ }
  try { fs.rmSync(hostRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  delete process.env.WEBMM_HOST_ROOT;
  delete process.env.WEBMM_AUTOMATION_ROOT;
  delete process.env.WEBMM_CP_INTERNAL_URL;
  delete process.env.WEBMM_RUNTIME_AUTH_KEY;
});

const TEST_RUNTIME_KEY = 'provisioner-legacy-test-master-key-0123456789abcdef';
function makeProvisioner() {
  return createProvisioner({ dockerSocket: fake.sock, provisionerSocket: provSock, authToken: 'test-token-12345678', runtimeAuthKey: TEST_RUNTIME_KEY });
}

// Fresh module with env-captured removal bounds (REMOVE_* consts are read at
// require time; the top-level import keeps defaults for the other tests).
function makeProvisionerWithEnv(env) {
  const key = require.resolve('../../src/provisioner/service.js');
  delete require.cache[key];
  const saved = {};
  for (const k of Object.keys(env)) { saved[k] = process.env[k]; process.env[k] = String(env[k]); }
  const svc = require('../../src/provisioner/service.js');
  const prov = svc.createProvisioner({ dockerSocket: fake.sock, provisionerSocket: provSock, authToken: 'test-token-12345678', runtimeAuthKey: TEST_RUNTIME_KEY });
  for (const k of Object.keys(env)) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  return prov;
}

describe('provisioner service (fake Docker Engine)', () => {
  const USER_A = 'a'.repeat(32);
  const USER_B = 'b'.repeat(32);

  it('ensure is idempotent and concurrency-safe: one container per user', async () => {
    const prov = makeProvisioner();
    await prov.start();
    const call = (method, params) => callProvisioner({ socketPath: provSock, authToken: 'test-token-12345678', method, params });
    const [r1, r2] = await Promise.all([
      call('ensureRuntime', { userId: USER_A }),
      call('ensureRuntime', { userId: USER_A }),
    ]);
    expect(r1.runtimeId).toBe(r2.runtimeId);
    // Singleton + exactly one user runtime.
    expect(fake.state.containers.size).toBe(2);
    const { userStateDirs } = require('../../src/provisioner/service.js');
    const { deriveResourceNames: deriveHostNames } = require('../../src/control-plane/user-ids.js');
    const hostDirs = userStateDirs(process.env.WEBMM_HOST_ROOT, deriveHostNames(USER_A).suffix);
    expect(fs.existsSync(hostDirs.dataDir)).toBe(true);
    expect(fs.existsSync(hostDirs.logsDir)).toBe(true);
    expect(fake.state.networks.has('webmm-net-' + r1.runtimeId.slice(3))).toBe(true);
  });

  it('server-owned hardening contract on created containers', async () => {
    const prov = makeProvisioner();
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
    expect(body.Labels['webmm.gateway-contract']).toBe('v1');
    for (const bind of body.HostConfig.Binds) {
      expect(bind).not.toContain('/var/run/docker.sock');
    }
    expect(body.HostConfig.Binds.some((b) => b.endsWith(':/automation:ro'))).toBe(true);
    // Host-root binds (WMM-20261006-01): data/logs from <ROOT>/users/<suffix>, never named volumes.
    const { deriveResourceNames: deriveBindNames } = require('../../src/control-plane/user-ids.js');
    const svcDirs = require('../../src/provisioner/service.js').userStateDirs(process.env.WEBMM_HOST_ROOT, deriveBindNames(USER_A).suffix);
    expect(body.HostConfig.Binds.some((b) => b === `${svcDirs.dataDir}:/data`)).toBe(true);
    expect(body.HostConfig.Binds.some((b) => b === `${svcDirs.logsDir}:/logs`)).toBe(true);
    expect(body.HostConfig.Binds.some((b) => b.startsWith('webmm-'))).toBe(false);
    // v1 Env carries exactly the derived API_TOKEN and no other secret.
    const tokenEntries = body.Env.filter((e) => String(e).startsWith('API_TOKEN='));
    expect(tokenEntries).toHaveLength(1);
    expect(tokenEntries[0].slice('API_TOKEN='.length)).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(body.Env)).not.toMatch(/SECRET|PASSWORD/i);
    // WMM-20261009-03: identity-env для v1 dispatch loop — WEBMM_USER_ID
    // валиден + WEBMM_CP_INTERNAL_URL дефолт. Мастер-ключ в Env не едет.
    const { assertValidUserId: assertValidUid } = require('../../src/control-plane/user-ids.js');
    const userIdEntry = body.Env.find((e) => String(e).startsWith('WEBMM_USER_ID='));
    expect(userIdEntry).toBeTruthy();
    expect(() => assertValidUid(userIdEntry.slice('WEBMM_USER_ID='.length))).not.toThrow();
    expect(userIdEntry.slice('WEBMM_USER_ID='.length)).toBe(USER_A);
    const cpUrlEntry = body.Env.find((e) => String(e).startsWith('WEBMM_CP_INTERNAL_URL='));
    expect(cpUrlEntry).toBe('WEBMM_CP_INTERNAL_URL=http://webmm-control-plane:3101');
    // WMM-20261009-04: fixed container-side catalogue mount point. The v1
    // scheduler tick resolves its snapshot source from this env; without it
    // every scheduled occurrence fails PROJECT_NOT_FOUND (tick falls back to
    // /app/automation, absent). Not a secret — covered by the SECRET scan.
    expect(body.Env).toContain('WEBMM_CATALOGUE_ROOT=/automation');
    // Unique per-user DNS alias (never the shared bare `runtime`).
    const { runtimeAliasForUser } = require('../../src/control-plane/user-ids.js');
    const { deriveResourceNames: deriveNames } = require('../../src/control-plane/user-ids.js');
    const aliasNames = deriveNames(USER_A);
    expect(body.NetworkingConfig.EndpointsConfig[body.HostConfig.NetworkMode].Aliases).toEqual([runtimeAliasForUser(USER_A)]);
    expect(runtimeAliasForUser(USER_A)).toBe(`runtime-${aliasNames.suffix}`);
    // Browser scratch tmpfs parity contract (WMM-20260925-01): the three
    // mounts stay present with bounded sizes; noexec was proven
    // launch-irrelevant on the target host, so it stays pinned as-is to
    // prevent silent divergence in either direction.
    expect(body.HostConfig.Tmpfs).toEqual({
      '/tmp': 'rw,noexec,nosuid,uid=10001,gid=10001,size=256m',
      '/home/multimanager/.cache': 'rw,noexec,nosuid,uid=10001,gid=10001,size=64m',
      '/home/multimanager/.config': 'rw,noexec,nosuid,uid=10001,gid=10001,size=64m',
    });
    // Smoke-sized resource envelope (sizing only, not proven density).
    expect(body.HostConfig.ShmSize).toBe(256 * 1024 * 1024);
    expect(body.HostConfig.NanoCpus).toBe(2 * 1000 * 1000 * 1000);
    expect(body.HostConfig.Memory).toBe(4 * 1024 * 1024 * 1024);
    // WMM-20261002-01: PID headroom for two concurrent cold Chromium starts.
    expect(body.HostConfig.PidsLimit).toBe(4096);
    expect(body.HostConfig.Init).toBe(true);
    // WMM-20261015-03: reboot survival. Docker resurrects the runtime before
    // the control plane boots; reconcileOnBoot then records the running
    // truth. unless-stopped (never 'always') — an operator stop is honoured.
    expect(body.HostConfig.RestartPolicy).toEqual({ Name: 'unless-stopped' });
    expect(JSON.stringify(body)).not.toMatch(/"RestartPolicy":\{"Name":"always"/);
  });

  it('explicit WEBMM_CP_INTERNAL_URL overrides the baked-in default', async () => {
    process.env.WEBMM_CP_INTERNAL_URL = 'http://127.0.0.1:3199';
    const prov = makeProvisioner();
    await prov.start();
    const call = (method, params) => callProvisioner({ socketPath: provSock, authToken: 'test-token-12345678', method, params });
    await call('ensureRuntime', { userId: USER_A });
    const body = fake.state.containerBodies[0];
    const cpUrlEntry = body.Env.find((e) => String(e).startsWith('WEBMM_CP_INTERNAL_URL='));
    expect(cpUrlEntry).toBe('WEBMM_CP_INTERNAL_URL=http://127.0.0.1:3199');
  });

  it('two users get distinct resources; remove is idempotent and scoped', async () => {
    const prov = makeProvisioner();
    await prov.start();
    const call = (method, params) => callProvisioner({ socketPath: provSock, authToken: 'test-token-12345678', method, params });
    const a = await call('ensureRuntime', { userId: USER_A });
    const b = await call('ensureRuntime', { userId: USER_B });
    expect(a.runtimeId).not.toBe(b.runtimeId);
    // Singleton + two user runtimes.
    expect(fake.state.containers.size).toBe(3);
    const { userStateDirs: userDirsFn } = require('../../src/provisioner/service.js');
    const { deriveResourceNames: deriveAB } = require('../../src/control-plane/user-ids.js');
    const dirsA = userDirsFn(process.env.WEBMM_HOST_ROOT, deriveAB(USER_A).suffix);
    const dirsB = userDirsFn(process.env.WEBMM_HOST_ROOT, deriveAB(USER_B).suffix);
    expect(fs.existsSync(dirsA.dataDir)).toBe(true);
    expect(fs.existsSync(dirsB.dataDir)).toBe(true);
    await call('removeRuntime', { userId: USER_A });
    await call('removeRuntime', { userId: USER_A }); // idempotent
    // Singleton + B remain.
    expect(fake.state.containers.size).toBe(2);
    // Host state dirs are NEVER deleted (disable keeps data); B's network intact.
    expect(fs.existsSync(dirsA.dataDir)).toBe(true);
    expect(fs.existsSync(dirsB.dataDir)).toBe(true);
    expect(fake.state.networks.has(deriveAB(USER_B).networkName)).toBe(true);
    expect(fake.state.networks.has(deriveAB(USER_A).networkName)).toBe(false);
    const status = await call('getRuntimeStatus', { userId: USER_A });
    expect(status.state).toBe('absent');
  });

  it('rejects bad credentials, invalid userId and unknown Docker params over the socket', async () => {
    const prov = makeProvisioner();
    await prov.start();
    // Wrong token.
    await expect(callProvisioner({ socketPath: provSock, authToken: 'wrong-token-xxxxxxxx', method: 'getRuntimeStatus', params: { userId: USER_A } }))
      .rejects.toMatchObject({ code: expect.any(String) });
    // Invalid userId reaches INVALID_USER_ID, creates nothing (only singleton present).
    await expect(callProvisioner({ socketPath: provSock, authToken: 'test-token-12345678', method: 'ensureRuntime', params: { userId: '../../evil' } }))
      .rejects.toMatchObject({ code: 'INVALID_USER_ID' });
    expect(fake.state.containers.size).toBe(1);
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
    expect(fake.state.containers.size).toBe(1);
    expect(validateRequest({ v: 1, method: 'nope', params: {}, id: null }).ok).toBe(false);
  });

  it('webmmLabelsMatch requires exact ownership over the webmm.* namespace', async () => {
    const svc = require('../../src/provisioner/service.js');
    const { deriveResourceNames, expectedLabels } = require('../../src/control-plane/user-ids.js');
    const names = deriveResourceNames(USER_A);
    const expected = expectedLabels(USER_A, names.runtimeId);
    expect(svc.webmmLabelsMatch(expected, expected)).toBe(true);
    // Missing key, divergent value, or extra webmm.* key → foreign.
    const missing = { ...expected };
    delete missing['webmm.runtime-id'];
    expect(svc.webmmLabelsMatch(missing, expected)).toBe(false);
    expect(svc.webmmLabelsMatch({ ...expected, 'webmm.user-id': '0'.repeat(32) }, expected)).toBe(false);
    expect(svc.webmmLabelsMatch({ ...expected, 'webmm.evil': '1' }, expected)).toBe(false);
    expect(svc.webmmLabelsMatch({}, expected)).toBe(false);
    // Non-webmm.* keys (engine-added) are ignored.
    expect(svc.webmmLabelsMatch({ ...expected, 'com.docker.foo': 'bar' }, expected)).toBe(true);
  });

  it('ensure fails closed on same-named foreign network, creates nothing', async () => {
    const prov = makeProvisioner();
    await prov.start();
    const call = (method, params) => callProvisioner({ socketPath: provSock, authToken: 'test-token-12345678', method, params });
    const { deriveResourceNames } = require('../../src/control-plane/user-ids.js');
    const names = deriveResourceNames(USER_A);
    // Foreign pre-existing network (mis-scoped labels).
    fake.state.networks.set(names.networkName, { 'webmm.managed-by': 'someone-else' });
    await expect(call('ensureRuntime', { userId: USER_A })).rejects.toMatchObject({ code: 'RUNTIME_CONFLICT' });
    // Nothing created (only singleton), foreign network untouched.
    expect(fake.state.containers.size).toBe(1);
    expect(fake.state.networks.get(names.networkName)).toEqual({ 'webmm.managed-by': 'someone-else' });
  });

  it('removeRuntime never deletes same-named foreign network', async () => {
    const prov = makeProvisioner();
    await prov.start();
    const call = (method, params) => callProvisioner({ socketPath: provSock, authToken: 'test-token-12345678', method, params });
    const { deriveResourceNames } = require('../../src/control-plane/user-ids.js');
    const names = deriveResourceNames(USER_A);
    // No owned container; foreign same-named network exists.
    fake.state.networks.set(names.networkName, { 'webmm.scope': 'user-deadbeefcafe' });
    await expect(call('removeRuntime', { userId: USER_A })).rejects.toMatchObject({ code: 'RUNTIME_CONFLICT' });
    // Foreign network is intact.
    expect(fake.state.networks.has(names.networkName)).toBe(true);
  });

  it('DELETE timeout still converges when the daemon completes late', async () => {
    const prov = makeProvisionerWithEnv({ WEBMM_REMOVE_TIMEOUT_MS: 200, WEBMM_REMOVE_ABSENCE_WAIT_MS: 5000, WEBMM_REMOVE_POLL_MS: 50 });
    await prov.start();
    const call = (method, params) => callProvisioner({ socketPath: provSock, authToken: 'test-token-12345678', method, params });
    const { deriveResourceNames } = require('../../src/control-plane/user-ids.js');
    const names = deriveResourceNames(USER_A);
    const first = await call('ensureRuntime', { userId: USER_A });
    fake.state.containers.get(names.containerName).info.State = { Running: false, Status: 'exited', ExitCode: 0 };
    // Daemon hangs the DELETE response but applies it 400ms late.
    fake.state.deleteApplyLateMs = 400;
    const bodiesBefore = fake.state.containerBodies.length;
    const second = await call('ensureRuntime', { userId: USER_A });
    expect(second.runtimeId).toBe(first.runtimeId);
    expect(second.state).toBe('starting');
    // Exactly one runtime DELETE fired (no duplicate) and one replacement
    // created (volume-init helper DELETEs are harness scaffolding).
    expect(fake.state.calls.filter((c) => c.startsWith('DELETE /containers/') && !c.includes('-volume-init'))).toHaveLength(1);
    expect(fake.state.containerBodies.length).toBe(bodiesBefore + 1);
    expect(fake.state.containers.get(names.containerName).info.State.Running).toBe(true);
  }, 20000);

  it('stuck removal fails hard without creating over the container', async () => {
    const prov = makeProvisionerWithEnv({ WEBMM_REMOVE_ABSENCE_WAIT_MS: 300, WEBMM_REMOVE_POLL_MS: 50 });
    await prov.start();
    const call = (method, params) => callProvisioner({ socketPath: provSock, authToken: 'test-token-12345678', method, params });
    const { deriveResourceNames } = require('../../src/control-plane/user-ids.js');
    const names = deriveResourceNames(USER_A);
    await call('ensureRuntime', { userId: USER_A });
    fake.state.containers.get(names.containerName).info.State = { Running: false, Status: 'exited', ExitCode: 0 };
    fake.state.retainOnDelete = true;
    const bodiesBefore = fake.state.containerBodies.length;
    await expect(call('ensureRuntime', { userId: USER_A })).rejects.toMatchObject({ code: 'PROVISIONING_FAILED' });
    fake.state.retainOnDelete = false;
    // Nothing created over the stuck container; host dirs/network intact.
    expect(fake.state.containerBodies.length).toBe(bodiesBefore);
    expect(fake.state.containers.has(names.containerName)).toBe(true);
    const { userStateDirs: stuckDirsFn } = require('../../src/provisioner/service.js');
    const { deriveResourceNames: deriveStuck } = require('../../src/control-plane/user-ids.js');
    expect(fs.existsSync(stuckDirsFn(process.env.WEBMM_HOST_ROOT, deriveStuck(USER_A).suffix).dataDir)).toBe(true);
  }, 20000);

  it('DELETE 404 races to a fresh create', async () => {
    const prov = makeProvisioner();
    await prov.start();
    const call = (method, params) => callProvisioner({ socketPath: provSock, authToken: 'test-token-12345678', method, params });
    const { deriveResourceNames } = require('../../src/control-plane/user-ids.js');
    const names = deriveResourceNames(USER_A);
    await call('ensureRuntime', { userId: USER_A });
    fake.state.containers.get(names.containerName).info.State = { Running: false, Status: 'exited', ExitCode: 0 };
    fake.state.failDeleteStatusOnce = 404;
    const bodiesBefore = fake.state.containerBodies.length;
    const res = await call('ensureRuntime', { userId: USER_A });
    expect(res.state).toBe('starting');
    expect(fake.state.containerBodies.length).toBe(bodiesBefore + 1);
  });

  it('same-named foreign container is treated as absent and never touched', async () => {
    const prov = makeProvisioner();
    await prov.start();
    const call = (method, params) => callProvisioner({ socketPath: provSock, authToken: 'test-token-12345678', method, params });
    const { deriveResourceNames: deriveNames2 } = require('../../src/control-plane/user-ids.js');
    const names2 = deriveNames2(USER_A);
    fake.state.containers.set(names2.containerName, {
      info: {
        Id: 'id-foreign',
        Name: names2.containerName,
        Config: { Labels: { 'webmm.managed-by': 'someone-else' }, Env: [] },
        State: { Running: true, Status: 'running', ExitCode: 0 },
        HostConfig: {},
      },
      config: {},
    });
    const status2 = await call('getRuntimeStatus', { userId: USER_A });
    expect(status2.state).toBe('absent');
    // ensure cannot hijack the name (daemon 409 → fail closed)...
    await expect(call('ensureRuntime', { userId: USER_A })).rejects.toBeDefined();
    // ...and the foreign container was never stopped or removed.
    const foreign = fake.state.containers.get(names2.containerName);
    expect(foreign).toBeDefined();
    expect(foreign.info.State.Running).toBe(true);
  });

  it('stopped exact v1 ensure recreates (remove+create), never docker-starts, preserves volumes/network', async () => {
    const prov = makeProvisioner();
    await prov.start();
    const call = (method, params) => callProvisioner({ socketPath: provSock, authToken: 'test-token-12345678', method, params });
    const { deriveResourceNames, expectedLabels } = require('../../src/control-plane/user-ids.js');
    const svc = require('../../src/provisioner/service.js');
    const names = deriveResourceNames(USER_A);
    const first = await call('ensureRuntime', { userId: USER_A });
    expect(first.state).toBe('starting');
    // Simulate a stopped container (Docker stop → start would SIGTRAP the
    // browser chain on the target host, so it must never be revived).
    const entry = fake.state.containers.get(names.containerName);
    entry.info.State = { Running: false, Status: 'exited', ExitCode: 0 };
    const { userStateDirs: keepDirsFn } = require('../../src/provisioner/service.js');
    const keepDirs = keepDirsFn(process.env.WEBMM_HOST_ROOT, names.suffix);
    fs.writeFileSync(path.join(keepDirs.dataDir, '.keep-probe'), 'keep');
    const networksBefore = new Set(fake.state.networks.keys());
    const bodiesBefore = fake.state.containerBodies.length;
    const callsBefore = fake.state.calls.length;
    const second = await call('ensureRuntime', { userId: USER_A });
    expect(second.runtimeId).toBe(first.runtimeId);
    expect(second.state).toBe('starting');
    // Exactly one replacement container body; same server-owned contract.
    expect(fake.state.containerBodies.length).toBe(bodiesBefore + 1);
    expect(fake.state.containerBodies[1].Labels).toEqual(fake.state.containerBodies[0].Labels);
    expect(fake.state.containerBodies[1].HostConfig.Tmpfs).toEqual(fake.state.containerBodies[0].HostConfig.Tmpfs);
    // Host data and network retained, never deleted or recreated.
    expect(fs.readFileSync(path.join(keepDirs.dataDir, '.keep-probe'), 'utf8')).toBe('keep');
    expect(new Set(fake.state.networks.keys())).toEqual(networksBefore);
    // Call order proves remove+create: DELETE then exactly one start, and no
    // network DELETE anywhere in the run (helper chown calls excluded).
    const recent = fake.state.calls.slice(callsBefore).filter((c) => !c.includes('-volume-init'));
    expect(recent).toEqual([
      `DELETE /containers/${names.containerName}`,
      `POST /containers/${names.containerName}/start`,
    ]);
    expect(fake.state.calls.some((c) => c.startsWith('DELETE /networks/'))).toBe(false);
    // Labels still exact-owned after recreate.
    expect(svc.webmmLabelsMatch(
      fake.state.containers.get(names.containerName).info.Config.Labels,
      expectedLabels(USER_A, second.runtimeId),
    )).toBe(true);
  });

  it('running ensure is a no-op; stopped ensure removes without re-stopping', async () => {    const prov = makeProvisioner();
    await prov.start();
    const call = (method, params) => callProvisioner({ socketPath: provSock, authToken: 'test-token-12345678', method, params });
    const { deriveResourceNames } = require('../../src/control-plane/user-ids.js');
    const names = deriveResourceNames(USER_A);
    await call('ensureRuntime', { userId: USER_A });
    // Container still Running at ensure (stop raced): straight to remove.
    const callsBefore = fake.state.calls.length;
    await call('ensureRuntime', { userId: USER_A });
    expect(fake.state.calls.slice(callsBefore)).toEqual([]);
    // Stopped container: remove+create with no stop call either (helper excluded).
    fake.state.containers.get(names.containerName).info.State = { Running: false, Status: 'exited', ExitCode: 0 };
    const callsBefore2 = fake.state.calls.length;
    await call('ensureRuntime', { userId: USER_A });
    expect(fake.state.calls.slice(callsBefore2).filter((c) => !c.includes('-volume-init'))).toEqual([
      `DELETE /containers/${names.containerName}`,
      `POST /containers/${names.containerName}/start`,
    ]);
  });

  it('failed exact v1 ensure recreates as well', async () => {    const prov = makeProvisioner();
    await prov.start();
    const call = (method, params) => callProvisioner({ socketPath: provSock, authToken: 'test-token-12345678', method, params });
    const { deriveResourceNames } = require('../../src/control-plane/user-ids.js');
    const names = deriveResourceNames(USER_A);
    await call('ensureRuntime', { userId: USER_A });
    fake.state.containers.get(names.containerName).info.State = { Running: false, Status: 'exited', ExitCode: 137 };
    const bodiesBefore = fake.state.containerBodies.length;
    const res = await call('ensureRuntime', { userId: USER_A });
    expect(res.state).toBe('starting');
    expect(fake.state.containerBodies.length).toBe(bodiesBefore + 1);
    expect(fake.state.containers.get(names.containerName).info.State.Running).toBe(true);
  });

  it('parallel ensure on stopped creates exactly one replacement', async () => {
    const prov = makeProvisioner();
    await prov.start();
    const call = (method, params) => callProvisioner({ socketPath: provSock, authToken: 'test-token-12345678', method, params });
    const { deriveResourceNames } = require('../../src/control-plane/user-ids.js');
    const names = deriveResourceNames(USER_A);
    const first = await call('ensureRuntime', { userId: USER_A });
    fake.state.containers.get(names.containerName).info.State = { Running: false, Status: 'exited', ExitCode: 0 };
    const [r1, r2] = await Promise.all([
      call('ensureRuntime', { userId: USER_A }),
      call('ensureRuntime', { userId: USER_A }),
    ]);
    expect(r1.runtimeId).toBe(first.runtimeId);
    expect(r2.runtimeId).toBe(first.runtimeId);
    // Initial body + exactly one replacement; singleton + one runtime.
    expect(fake.state.containerBodies.length).toBe(2);
    expect(fake.state.containers.size).toBe(2);
    expect(fake.state.containers.has(names.containerName)).toBe(true);
  });

  it('recreate fails closed on divergent network labels, stopped container untouched', async () => {
    const prov = makeProvisioner();
    await prov.start();
    const call = (method, params) => callProvisioner({ socketPath: provSock, authToken: 'test-token-12345678', method, params });
    const { deriveResourceNames, expectedLabels } = require('../../src/control-plane/user-ids.js');
    const names = deriveResourceNames(USER_A);
    const labels = expectedLabels(USER_A, names.runtimeId);
    fake.state.containers.set(names.containerName, {
      info: {
        Id: `id-${names.containerName}`,
        Name: names.containerName,
        Config: { Labels: { ...labels }, Env: ['API_TOKEN=' + 'a'.repeat(64)] },
        State: { Running: false, Status: 'exited', ExitCode: 0 },
        HostConfig: {},
      },
      config: {},
    });
    fake.state.networks.set(names.networkName, { 'webmm.managed-by': 'someone-else' });
    await expect(call('ensureRuntime', { userId: USER_A })).rejects.toMatchObject({ code: 'RUNTIME_CONFLICT' });
    // Stopped container never deleted/started; foreign network intact; nothing created.
    const kept = fake.state.containers.get(names.containerName);
    expect(kept).toBeDefined();
    expect(kept.info.State.Running).toBe(false);
    expect(fake.state.networks.get(names.networkName)).toEqual({ 'webmm.managed-by': 'someone-else' });
    expect(fake.state.calls.some((c) => c.startsWith('DELETE') || c.includes('/start'))).toBe(false);
    expect(fake.state.containerBodies.length).toBe(0);
  });
});
