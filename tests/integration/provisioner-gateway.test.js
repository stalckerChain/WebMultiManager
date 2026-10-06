import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';

const { createProvisioner } = require('../../src/provisioner/service.js');
const { callProvisioner } = require('../../src/control-plane/provisioner-client.js');
const { deriveResourceNames, expectedLabels, expectedLabelsV0 } = require('../../src/control-plane/user-ids.js');
const { deriveRuntimeApiToken } = require('../../src/runtime-auth.js');
const { CONTROL_PLANE_CONTAINER_NAME, CONTROL_PLANE_EXPECTED_LABELS } = require('../../src/control-plane/user-ids.js');

const MASTER_KEY = 'provisioner-test-master-key-0123456789abcdef';
const AUTH = 'test-token-12345678';

/**
 * Fake Docker Engine with singleton, network connect/disconnect and alias
 * tracking. Mirrors the production Docker API subset used by the provisioner.
 */
function startFakeDocker() {
  const state = {
    containers: new Map(),
    volumes: new Map(),
    networks: new Map([['bridge', { Labels: {}, Containers: {} }]]),
    containerBodies: [],
    connects: [],
    disconnects: [],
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
        state.volumes.delete(decodeURIComponent(p.slice('/volumes/'.length)));
        return send(204);
      }
      if (req.method === 'GET' && p.startsWith('/networks/') && !p.endsWith('/connect') && !p.endsWith('/disconnect')) {
        const name = decodeURIComponent(p.slice('/networks/'.length));
        if (state.networks.has(name)) {
          const entry = state.networks.get(name);
          return send(200, { Name: name, Labels: entry.Labels || {}, Containers: entry.Containers || {} });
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
        const target = json.Container;
        // Resolve singleton id for membership tracking.
        const singleton = state.containers.get(CONTROL_PLANE_CONTAINER_NAME);
        const memberId = singleton ? singleton.info.Id : `id-${target}`;
        entry.Containers = entry.Containers || {};
        if (entry.Containers[memberId]) return send(409, { message: 'already connected' });
        entry.Containers[memberId] = { Name: target, EndpointID: 'ep' };
        state.connects.push({ network: netName, container: target });
        return send(200, {});
      }
      if (req.method === 'POST' && p.endsWith('/disconnect')) {
        const netName = decodeURIComponent(p.slice('/networks/'.length, -'/disconnect'.length));
        const entry = state.networks.get(netName);
        if (!entry) return send(404, { message: 'no such network' });
        const target = json.Container;
        const singleton = state.containers.get(CONTROL_PLANE_CONTAINER_NAME);
        const memberId = singleton ? singleton.info.Id : `id-${target}`;
        if (entry.Containers) delete entry.Containers[memberId];
        state.disconnects.push({ network: netName, container: target });
        return send(200, {});
      }
      if (req.method === 'DELETE' && p.startsWith('/networks/')) {
        state.networks.delete(decodeURIComponent(p.slice('/networks/'.length)));
        return send(204);
      }
      // Container list (reconcile filter path) must precede generic inspect:
      // `/containers/json` otherwise matches the inspect prefix.
      if (req.method === 'GET' && p === '/containers/json') {
        const out = [];
        for (const [name, entry] of state.containers) {
          out.push({ Id: entry.info.Id, Names: [`/${name}`], State: entry.info.State.Running ? 'running' : 'exited', Labels: entry.info.Config.Labels });
        }
        return send(200, out);
      }
      if (req.method === 'GET' && p.startsWith('/containers/') && p.endsWith('/json')) {
        const name = decodeURIComponent(p.slice('/containers/'.length, -'/json'.length));
        const entry = state.containers.get(name);
        if (!entry) return send(404, { message: 'No such container' });
        return send(200, entry.info);
      }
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
        // Record alias from NetworkingConfig.
        const nets = (json.NetworkingConfig && json.NetworkingConfig.EndpointsConfig) || {};
        info._aliases = {};
        for (const [net, cfg] of Object.entries(nets)) info._aliases[net] = (cfg && cfg.Aliases) || [];
        state.containers.set(name, { info, config: json });
        return send(201, { Id: `id-${name}` });
      }
      const w = p.match(/^\/containers\/([^/]+)\/wait$/);
      if (req.method === 'POST' && w) {
        const entry = state.containers.get(decodeURIComponent(w[1]));
        if (!entry) return send(404, { message: 'No such container' });
        return send(200, { StatusCode: 0 });
      }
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-fakedocker-gw-'));
  const sock = path.join(dir, 'docker.sock');
  return new Promise((resolve) => {
    server.listen(sock, () => resolve({ server, sock, dir, state }));
  });
}

function seedSingleton(fake) {
  fake.state.containers.set(CONTROL_PLANE_CONTAINER_NAME, {
    info: {
      Id: 'id-webmm-control-plane',
      Name: CONTROL_PLANE_CONTAINER_NAME,
      Config: { Labels: { ...CONTROL_PLANE_EXPECTED_LABELS }, Env: [] },
      State: { Running: true, Status: 'running', ExitCode: 0 },
      HostConfig: {},
    },
    config: {},
  });
}

let fake;
let provDir;
let provSock;
let hostRoot;

beforeEach(async () => {
  fake = await startFakeDocker();
  provDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-prov-gw-'));
  provSock = path.join(provDir, 'provisioner.sock');
  hostRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-hostroot-gw-'));
  fs.mkdirSync(path.join(hostRoot, 'automation'), { recursive: true });
  process.env.WEBMM_HOST_ROOT = hostRoot;
  delete process.env.WEBMM_AUTOMATION_ROOT;
  process.env.WEBMM_RUNTIME_AUTH_KEY = MASTER_KEY;
  delete process.env.WEBMM_CONFIG_ROOT;
  seedSingleton(fake);
});

afterEach(async () => {
  await new Promise((r) => fake.server.close(r));
  try { fs.rmSync(fake.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  try { fs.rmSync(provDir, { recursive: true, force: true }); } catch { /* ignore */ }
  try { fs.rmSync(hostRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  delete process.env.WEBMM_HOST_ROOT;
  delete process.env.WEBMM_AUTOMATION_ROOT;
  delete process.env.WEBMM_RUNTIME_AUTH_KEY;
});

describe('provisioner gateway contract (fake Docker)', () => {
  const USER_A = 'a'.repeat(32);
  const USER_B = 'b'.repeat(32);

  function startProv() {
    const prov = createProvisioner({ dockerSocket: fake.sock, provisionerSocket: provSock, authToken: AUTH, runtimeAuthKey: MASTER_KEY });
    return prov.start().then(() => prov);
  }
  function call(method, params) {
    return callProvisioner({ socketPath: provSock, authToken: AUTH, method, params });
  }

  it('creates v1 runtime with derived API_TOKEN, unique alias and labels, joins singleton', async () => {
    await startProv();
    const r = await call('ensureRuntime', { userId: USER_A });
    expect(r.state).toBe('starting');
    expect(fake.state.containerBodies).toHaveLength(1);
    const body = fake.state.containerBodies[0];
    const names = deriveResourceNames(USER_A);
    const { runtimeAliasForUser } = require('../../src/control-plane/user-ids.js');
    const aliasA = runtimeAliasForUser(USER_A);
    const aliasB = runtimeAliasForUser(USER_B);
    expect(aliasA).toMatch(/^runtime-[0-9a-f]{12}$/);
    expect(aliasA).not.toBe('runtime');
    expect(aliasA).not.toBe(aliasB);
    expect(body.Labels).toMatchObject(expectedLabels(USER_A, names.runtimeId));
    expect(body.Labels['webmm.gateway-contract']).toBe('v1');
    const envToken = (body.Env.find((e) => e.startsWith('API_TOKEN=')) || '').slice('API_TOKEN='.length);
    expect(envToken).toBe(deriveRuntimeApiToken(USER_A, MASTER_KEY));
    expect(body.NetworkingConfig.EndpointsConfig[names.networkName].Aliases).toEqual([aliasA]);
    // Singleton joined exactly this network, idempotent on second ensure.
    await call('ensureRuntime', { userId: USER_A });
    const net = fake.state.networks.get(names.networkName);
    expect(Object.keys(net.Containers || {})).toHaveLength(1);
    expect(fake.state.connects.filter((c) => c.network === names.networkName)).toHaveLength(1);
  });

  it('two users get distinct aliases; singleton attached to both simultaneously', async () => {
    await startProv();
    await call('ensureRuntime', { userId: USER_A });
    await call('ensureRuntime', { userId: USER_B });
    const { runtimeAliasForUser } = require('../../src/control-plane/user-ids.js');
    const namesA = deriveResourceNames(USER_A);
    const namesB = deriveResourceNames(USER_B);
    const bodies = fake.state.containerBodies;
    expect(bodies).toHaveLength(2);
    const aliasA = bodies[0].NetworkingConfig.EndpointsConfig[namesA.networkName].Aliases;
    const aliasB = bodies[1].NetworkingConfig.EndpointsConfig[namesB.networkName].Aliases;
    expect(aliasA).toEqual([runtimeAliasForUser(USER_A)]);
    expect(aliasB).toEqual([runtimeAliasForUser(USER_B)]);
    expect(aliasA).not.toEqual(aliasB);
    // Singleton member of both networks at once — no switching needed.
    expect(Object.keys(fake.state.networks.get(namesA.networkName).Containers || {})).toHaveLength(1);
    expect(Object.keys(fake.state.networks.get(namesB.networkName).Containers || {})).toHaveLength(1);
  });

  it('rejects foreign singleton and never joins it', async () => {
    fake.state.containers.get(CONTROL_PLANE_CONTAINER_NAME).info.Config.Labels = { 'webmm.component': 'evil' };
    await startProv();
    await expect(call('ensureRuntime', { userId: USER_A })).rejects.toMatchObject({ code: 'RUNTIME_CONFLICT' });
    expect(fake.state.containers.has(deriveResourceNames(USER_A).containerName)).toBe(false);
    expect(fake.state.connects).toHaveLength(0);
  });

  it('reconcile restores singleton attachment to all exact v1 nets without duplicates', async () => {
    await startProv();
    await call('ensureRuntime', { userId: USER_A });
    await call('ensureRuntime', { userId: USER_B });
    const namesA = deriveResourceNames(USER_A);
    const namesB = deriveResourceNames(USER_B);
    // Simulate control-plane replacement: drop both memberships.
    fake.state.networks.get(namesA.networkName).Containers = {};
    fake.state.networks.get(namesB.networkName).Containers = {};
    // Simulate singleton replacement: new Id, same labels.
    fake.state.containers.get(CONTROL_PLANE_CONTAINER_NAME).info.Id = 'id-webmm-control-plane-v2';
    const out = await call('reconcileRuntimes', {});
    expect(out.runtimes.some((r) => r.userId === USER_A)).toBe(true);
    expect(out.runtimes.some((r) => r.userId === USER_B)).toBe(true);
    // Both re-attached simultaneously — unique aliases keep DNS deterministic.
    expect(Object.keys(fake.state.networks.get(namesA.networkName).Containers || {})).toHaveLength(1);
    expect(Object.keys(fake.state.networks.get(namesB.networkName).Containers || {})).toHaveLength(1);
    // Foreign same-named network is never joined.
    const namesF = deriveResourceNames('c'.repeat(32));
    fake.state.networks.set(namesF.networkName, { Labels: { 'webmm.managed-by': 'someone-else' }, Containers: {} });
    const out2 = await call('reconcileRuntimes', {});
    expect(Object.keys(fake.state.networks.get(namesF.networkName).Containers || {})).toHaveLength(0);
    expect(out2.runtimes.some((r) => r.userId === 'c'.repeat(32))).toBe(false);
  });

  it('remove disconnects singleton before deleting its network (scoped)', async () => {
    await startProv();
    await call('ensureRuntime', { userId: USER_A });
    await call('ensureRuntime', { userId: USER_B });
    const namesA = deriveResourceNames(USER_A);
    const namesB = deriveResourceNames(USER_B);
    await call('removeRuntime', { userId: USER_A });
    expect(fake.state.disconnects.some((d) => d.network === namesA.networkName)).toBe(true);
    expect(fake.state.networks.has(namesA.networkName)).toBe(false);
    expect(fake.state.networks.has(namesB.networkName)).toBe(true);
    // Idempotent second remove.
    await call('removeRuntime', { userId: USER_A });
  });

  it('v0 migration retains volumes/network, creates v1 and rejects foreign collision', async () => {
    await startProv();
    const names = deriveResourceNames(USER_A);
    const v0labels = expectedLabelsV0(USER_A, names.runtimeId);
    // Pre-create owned v0 resources: network + stopped v0 container.
    // Host state dirs are created by ensure (binds); volumes are gone.
    fake.state.networks.set(names.networkName, { Labels: { 'webmm.managed-by': 'webmm-provisioner', 'webmm.component': 'user-runtime', 'webmm.scope': `user-${names.suffix}` }, Containers: {} });
    fake.state.containers.set(names.containerName, {
      info: { Id: `id-${names.containerName}`, Name: names.containerName, Config: { Labels: v0labels, Env: ['API_TOKEN=old-arbitrary'] }, State: { Running: false, Status: 'exited', ExitCode: 0 }, HostConfig: {} },
      config: {},
    });
    const r = await call('ensureRuntime', { userId: USER_A });
    expect(['starting', 'running']).toContain(r.state);
    // Host dirs/network retained (same objects, not recreated).
    const { userStateDirs: gwDirsFn } = require('../../src/provisioner/service.js');
    const gwDirs = gwDirsFn(process.env.WEBMM_HOST_ROOT, names.suffix);
    expect(fs.existsSync(gwDirs.dataDir)).toBe(true);
    expect(fs.existsSync(gwDirs.logsDir)).toBe(true);
    expect(fake.state.networks.has(names.networkName)).toBe(true);
    // Exactly one container now, with v1 labels + derived token.
    const entry = fake.state.containers.get(names.containerName);
    expect(entry.info.Config.Labels['webmm.gateway-contract']).toBe('v1');
    const token = (fake.state.containerBodies[fake.state.containerBodies.length - 1].Env.find((e) => e.startsWith('API_TOKEN=')) || '').slice(10);
    expect(token).toBe(deriveRuntimeApiToken(USER_A, MASTER_KEY));
    // Foreign collision: same name, divergent labels → RUNTIME_CONFLICT, untouched.
    const namesB = deriveResourceNames(USER_B);
    fake.state.containers.set(namesB.containerName, {
      info: { Id: 'id-foreign', Name: namesB.containerName, Config: { Labels: { 'webmm.managed-by': 'someone-else' }, Env: [] }, State: { Running: true, Status: 'running', ExitCode: 0 }, HostConfig: {} },
      config: {},
    });
    await expect(call('ensureRuntime', { userId: USER_B })).rejects.toMatchObject({ code: 'RUNTIME_CONFLICT' });
    expect(fake.state.containers.get(namesB.containerName).info.State.Running).toBe(true);
  });
});
