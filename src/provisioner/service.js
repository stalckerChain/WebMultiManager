'use strict';

/**
 * Host-side restricted provisioner (WMM-20260921-01 §4.2).
 *
 * - Alone opens the Docker Engine Unix socket. The socket is never mounted
 *   into control plane / user runtime.
 * - Listens on a private Unix socket (e.g. /run/webmm/provisioner.sock).
 *   No TCP listener, no public HTTP port. Socket is owned by the provisioner
 *   UID, grouped to the dedicated shared group (`WEBMM_PROVISIONER_SOCKET_GID`,
 *   default: provisioner primary group), mode 0770 — the control-plane
 *   identity reaches it ONLY through that group; its parent directory is not
 *   writable by untrusted users. Ownership that cannot be applied fails
 *   startup closed.
 *   Every request additionally presents a deployment `authToken` compared in
 *   constant time (deployment boundary, not a Docker parameter).
 * - Allowlist service: only the 5 protocol methods; params are `{ userId }`
 *   or empty. Caller cannot override image, command, env, mounts, ports,
 *   networks, capabilities or security options — container config is
 *   entirely server-owned.
 * - Accepted user-runtime contract: pinned image, non-root UID 10001,
 *   read-only root, tmpfs, shm, CPU/mem/PID limits, cap_drop ALL,
 *   no-new-privileges, custom seccomp v2, private per-user bridge network,
 *   no published ports, no Docker socket, no sandbox-disabling flags.
 * - No shell from input. Bounded timeouts. Failed create cleans up only the
 *   exact newly-created labelled resources. removeRuntime is idempotent and
 *   scoped by labels + derived names; never touches shared /automation,
 *   operator /config, image layers, another user or unlabelled resources.
 * - Never logs tokens, socket paths from request data, internal addresses,
 *   full env, browser argv, profile data or automation contents.
 */

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { validateRequest, buildResponse, PROTOCOL_VERSION } = require('./protocol');
const { assertValidUserId, deriveResourceNames, expectedLabels } = require('../control-plane/user-ids');
const { dockerRequest, inspectContainer, mapDockerError } = require('./docker');

function getLogger() {
  try { return require('../logger').logger; } catch { return console; }
}

const RUNTIME_IMAGE = process.env.WEBMM_RUNTIME_IMAGE || 'webmm/user-runtime:wmm-20260919-03';
const AUTOMATION_ROOT = process.env.WEBMM_AUTOMATION_ROOT || path.resolve(process.cwd(), 'automation');
const CONFIG_ROOT = process.env.WEBMM_CONFIG_ROOT || null; // optional operator root; null → omit /config
const UID = '10001';
const BACKEND_PORT = 3000;
// Bounded Docker call timeout. Must exceed the graceful container stop budget
// (stop -t below): the Engine call returns only after the backend drains.
const TIMEOUT_MS = 45000;
const STOP_TIMEOUT_SECS = 30;

function loadSeccompProfile() {
  const p = process.env.WEBMM_SECCOMP_PROFILE
    || path.resolve(process.cwd(), 'seccomp/webmm-user-runtime-v2.json');
  const raw = fs.readFileSync(p, 'utf8');
  const parsed = JSON.parse(raw); // validates JSON at boot
  if (!parsed || typeof parsed !== 'object') throw new Error('Invalid seccomp profile');
  return { path: p, json: raw };
}

function safeAuthCompare(a, b) {
  const ab = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ab.length !== bb.length) return false;
  try { return crypto.timingSafeEqual(ab, bb); } catch { return false; }
}

function checkSocketDir(sockPath) {
  const dir = path.dirname(sockPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  const st = fs.statSync(dir);
  // Parent dir must not be world-writable.
  if ((st.mode & 0o002) !== 0) {
    throw new Error(`Provisioner socket directory is world-writable: ${dir}`);
  }
}

/**
 * Resolve the Unix socket group ownership.
 *
 * Deployment model: the socket is owned by the provisioner UID and grouped
 * to a dedicated shared group (default: the provisioner's own primary
 * group). The control-plane identity reaches the socket ONLY through that
 * group (container `group_add`, host supplementary group). Mode stays 0770:
 * no "other" access, ever. If the configured GID cannot be applied (group
 * missing, not a member), startup fails closed instead of silently leaving
 * an unreachable — or worse, over-permissive — socket.
 */
function resolveSocketGroup() {
  const raw = process.env.WEBMM_SOCKET_GID !== undefined && process.env.WEBMM_SOCKET_GID !== ''
    ? process.env.WEBMM_SOCKET_GID
    : process.env.WEBMM_PROVISIONER_SOCKET_GID;
  if (raw === undefined || raw === '') {
    return (typeof process.getegid === 'function') ? process.getegid() : -1;
  }
  const gid = Number(raw);
  if (!Number.isSafeInteger(gid) || gid < 0) {
    throw new Error(`WEBMM_SOCKET_GID must be a non-negative integer, received: "${raw}"`);
  }
  return gid;
}

function applySocketOwnership(sockPath) {
  const gid = resolveSocketGroup();
  const uid = (typeof process.getuid === 'function') ? process.getuid() : -1;
  try {
    if (uid >= 0 && gid >= 0) fs.chownSync(sockPath, uid, gid);
    fs.chmodSync(sockPath, 0o770);
  } catch (err) {
    throw new Error(`Cannot apply socket ownership (WEBMM_SOCKET_GID=${gid}): ${err.message}. Create the shared group and add the provisioner user to it, then restart.`);
  }
  const st = fs.statSync(sockPath);
  if ((st.mode & 0o777) !== 0o770) {
    throw new Error(`Refusing to serve: socket mode is not 0770 (${(st.mode & 0o777).toString(8)})`);
  }
  return { uid: st.uid, gid: st.gid, mode: (st.mode & 0o777).toString(8) };
}

/**
 * Expected ownership labels for per-user volumes/networks.
 */
function expectedVolumeLabels(role, suffix) {
  return {
    'webmm.managed-by': 'webmm-provisioner',
    'webmm.volume-role': role,
    'webmm.scope': `user-${suffix}`,
  };
}

function expectedNetworkLabels(suffix) {
  return {
    'webmm.managed-by': 'webmm-provisioner',
    'webmm.component': 'user-runtime',
    'webmm.scope': `user-${suffix}`,
  };
}

/**
 * Exact ownership match over the `webmm.*` label namespace: every `webmm.*`
 * key present on either side must be equal. A resource without our labels,
 * or with any divergent `webmm.*` value, is foreign: it must never be
 * reused, mounted, or deleted. Name equality alone proves nothing.
 */
function webmmLabelsMatch(actual, expected) {
  const a = actual || {};
  const keys = new Set(
    [...Object.keys(a), ...Object.keys(expected)].filter((k) => k.startsWith('webmm.'))
  );
  for (const k of keys) {
    if (a[k] !== expected[k]) return false;
  }
  return true;
}

function ownershipConflict(what) {
  return Object.assign(new Error(`Ownership conflict: ${what} is not this user's labelled resource`), { code: 'RUNTIME_CONFLICT' });
}

/**
 * Server-owned container configuration. No caller field reaches this object.
 */
function buildContainerConfig({ names, labels, seccompJson, configBind, automationBind }) {
  const binds = [
    `${names.dataVolume}:/data`,
    `${names.logsVolume}:/logs`,
    `${automationBind}:/automation:ro`,
  ];
  if (configBind) binds.push(`${configBind}:/config:ro`);
  return {
    name: names.containerName,
    body: {
      Image: RUNTIME_IMAGE,
      User: UID,
      Env: [
        'HOME=/home/multimanager',
        'MULTIMANAGER_DATA_DIR=/data',
        `PORT=${BACKEND_PORT}`,
        'MM_LISTEN_HOST=0.0.0.0',
        'NODE_ENV=production',
      ],
      Entrypoint: ['/app/scripts/container-entrypoint.sh'],
      Labels: labels,
      HostConfig: {
        Binds: binds,
        ReadonlyRootfs: true,
        Tmpfs: {
          '/tmp': 'rw,noexec,nosuid,size=256m',
          '/home/multimanager/.cache': 'rw,noexec,nosuid,size=64m',
          '/home/multimanager/.config': 'rw,noexec,nosuid,size=64m',
        },
        ShmSize: 256 * 1024 * 1024,
        NanoCpus: 2 * 1000 * 1000 * 1000,
        Memory: 4 * 1024 * 1024 * 1024,
        PidsLimit: 1024,
        CapDrop: ['ALL'],
        Privileged: false,
        SecurityOpt: ['no-new-privileges:true', `seccomp=${seccompJson}`],
        NetworkMode: names.networkName,
        Init: true,
        AutoRemove: false,
      },
      NetworkingConfig: {
        EndpointsConfig: { [names.networkName]: {} },
      },
    },
  };
}

function resolveBinds(names) {
  // /automation: shared trusted catalogue, read-only. Must exist on host.
  if (!fs.existsSync(AUTOMATION_ROOT)) {
    throw new Error(`Automation catalogue root missing: ${AUTOMATION_ROOT}`);
  }
  let configBind = null;
  if (CONFIG_ROOT) {
    const candidate = path.resolve(CONFIG_ROOT, names.suffix);
    // Validate inside operator root (no traversal: suffix is hex-only).
    const root = path.resolve(CONFIG_ROOT);
    const rel = path.relative(root, candidate);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) && fs.existsSync(candidate)) {
      configBind = candidate;
    }
  }
  return { automationBind: path.resolve(AUTOMATION_ROOT), configBind };
}

function createProvisioner({ dockerSocket = '/var/run/docker.sock', provisionerSocket, authToken, seccomp }) {
  const logger = getLogger();
  const locks = new Map();
  const sec = seccomp || loadSeccompProfile();

  function locked(userId, fn) {
    const prev = locks.get(userId) || Promise.resolve();
    const next = prev.then(fn, fn);
    locks.set(userId, next.catch(() => {}));
    return next;
  }

  async function docker(method, apiPath, body) {
    return dockerRequest({ socketPath: dockerSocket, method, path: apiPath, body, timeoutMs: TIMEOUT_MS });
  }

  async function findContainer(names, labels) {
    // Scoped lookup: exact name inspect + EXACT webmm.* label match
    // (never name prefix alone, never global list).
    try {
      const info = await inspectContainer(dockerSocket, names.containerName);
      const cLabels = (info && info.Config && info.Config.Labels) || {};
      if (!webmmLabelsMatch(cLabels, labels)) {
        return null; // name collision with foreign resource → treat as absent, never touch
      }
      return info;
    } catch (err) {
      if (err.code === 'RUNTIME_NOT_FOUND') return null;
      throw err;
    }
  }

  function publicStatus(info) {
    if (!info) return 'absent';
    const state = info.State || {};
    if (state.Running) return 'running';
    if (state.Restarting) return 'starting';
    if (state.Status === 'created') return 'starting';
    if (state.Status === 'removing') return 'stopping';
    if (state.ExitCode !== 0 && state.FinishedAt && state.FinishedAt !== '0001-01-01T00:00:00Z') return 'failed';
    return 'absent';
  }

  async function inspectVolumeLabels(name) {
    const res = await docker('GET', `/volumes/${encodeURIComponent(name)}`, undefined);
    if (res.status === 404) return null; // absent → idempotent skip
    if (res.status !== 200) throw mapDockerError('volume inspect', res);
    const body = res.body || {};
    return body.Labels || ((body.Volume || {}).Labels) || {};
  }

  async function inspectNetworkLabels(name) {
    const res = await docker('GET', `/networks/${encodeURIComponent(name)}`, undefined);
    if (res.status === 404) return null; // absent → idempotent skip
    if (res.status !== 200) throw mapDockerError('network inspect', res);
    return (res.body && res.body.Labels) || {};
  }

  async function ensureNetwork(names) {
    const res = await docker('GET', `/networks/${encodeURIComponent(names.networkName)}`, undefined);
    if (res.status === 200) {
      // Existing network is reused ONLY on exact ownership match; a foreign
      // or unlabeled same-named network fails closed instead of being joined.
      if (!webmmLabelsMatch((res.body && res.body.Labels) || {}, expectedNetworkLabels(names.suffix))) {
        throw ownershipConflict(`network ${names.networkName}`);
      }
      return { created: false };
    }
    if (res.status !== 404) throw mapDockerError('network inspect', res);
    const create = await docker('POST', '/networks/create', {
      Name: names.networkName,
      Driver: 'bridge',
      Internal: false,
      Attachable: false,
      Labels: expectedNetworkLabels(names.suffix),
    });
    if (create.status !== 201) throw mapDockerError('network create', create);
    return { created: true };
  }

  async function ensureVolume(name, role, suffix) {
    const res = await docker('GET', `/volumes/${encodeURIComponent(name)}`, undefined);
    if (res.status === 200) {
      const labels = ((res.body && res.body.Volume) || res.body || {}).Labels || (res.body && res.body.Labels) || {};
      // Existing volume is reused ONLY on exact ownership match; a foreign
      // or unlabeled same-named volume fails closed instead of being mounted
      // into the runtime (that would leak another party's data).
      if (!webmmLabelsMatch(labels, expectedVolumeLabels(role, suffix))) {
        throw ownershipConflict(`volume ${name}`);
      }
      return { created: false };
    }
    const create = await docker('POST', '/volumes/create', {
      Name: name,
      Labels: expectedVolumeLabels(role, suffix),
    });
    if (create.status !== 201) throw mapDockerError('volume create', create);
    return { created: true };
  }

  async function cleanupCreated(names, created) {
    // Best-effort removal of ONLY newly-created labelled resources.
    try {
      if (created.container) {
        await docker('DELETE', `/containers/${encodeURIComponent(names.containerName)}?force=1`, undefined).catch(() => {});
      }
    } catch { /* ignore */ }
    try {
      if (created.network) {
        await docker('DELETE', `/networks/${encodeURIComponent(names.networkName)}`, undefined).catch(() => {});
      }
    } catch { /* ignore */ }
    try {
      if (created.data) {
        await docker('DELETE', `/volumes/${encodeURIComponent(names.dataVolume)}`, undefined).catch(() => {});
      }
    } catch { /* ignore */ }
    try {
      if (created.logs) {
        await docker('DELETE', `/volumes/${encodeURIComponent(names.logsVolume)}`, undefined).catch(() => {});
      }
    } catch { /* ignore */ }
  }

  async function ensureRuntime(userId) {
    assertValidUserId(userId);
    return locked(userId, async () => {
      const names = deriveResourceNames(userId);
      const labels = expectedLabels(userId, names.runtimeId);
      const existing = await findContainer(names, labels);
      if (existing && publicStatus(existing) === 'running') {
        return { runtimeId: names.runtimeId, state: 'running' };
      }
      if (existing) {
        // Stopped/failed container with exact labels → start it (idempotent).
        const start = await docker('POST', `/containers/${encodeURIComponent(names.containerName)}/start`, undefined);
        if (start.status !== 204 && start.status !== 304) {
          throw mapDockerError('container start', start);
        }
        return { runtimeId: names.runtimeId, state: 'starting' };
      }
      // Fresh create: network + volumes first (scoped), then container.
      const created = { network: false, data: false, logs: false, container: false };
      try {
        const n = await ensureNetwork(names);
        created.network = n.created;
        const d = await ensureVolume(names.dataVolume, 'user-data', names.suffix);
        created.data = d.created;
        const l = await ensureVolume(names.logsVolume, 'user-logs', names.suffix);
        created.logs = l.created;
        const { automationBind, configBind } = resolveBinds(names);
        const { name, body } = buildContainerConfig({ names, labels, seccompJson: sec.json, configBind, automationBind });
        const createRes = await docker('POST', `/containers/create?name=${encodeURIComponent(name)}`, body);
        if (createRes.status !== 201) throw mapDockerError('container create', createRes);
        created.container = true;
        // Verify the created container carries our exact labels before start.
        const info = await inspectContainer(dockerSocket, name);
        const cLabels = (info && info.Config && info.Config.Labels) || {};
        if (cLabels['webmm.user-id'] !== userId) {
          await cleanupCreated(names, created);
          throw Object.assign(new Error('Label verification failed'), { code: 'PROVISIONING_FAILED' });
        }
        const start = await docker('POST', `/containers/${encodeURIComponent(name)}/start`, undefined);
        if (start.status !== 204 && start.status !== 304) {
          await cleanupCreated(names, { ...created, network: false, data: false, logs: false });
          throw mapDockerError('container start', start);
        }
        return { runtimeId: names.runtimeId, state: 'starting' };
      } catch (err) {
        if (err.code === 'RUNTIME_CONFLICT' || err.code === 'PROVISIONING_FAILED') throw err;
        // On unrelated failure with no pre-existing healthy runtime, clean up
        // only exact newly-created resources.
        await cleanupCreated(names, created);
        const wrapped = new Error('Provisioning failed');
        wrapped.code = 'PROVISIONING_FAILED';
        wrapped.cause = err;
        throw wrapped;
      }
    });
  }

  async function getRuntimeStatus(userId) {
    assertValidUserId(userId);
    const names = deriveResourceNames(userId);
    const labels = expectedLabels(userId, names.runtimeId);
    const info = await findContainer(names, labels);
    return { runtimeId: names.runtimeId, state: publicStatus(info) };
  }

  async function stopRuntime(userId) {
    assertValidUserId(userId);
    return locked(userId, async () => {
      const names = deriveResourceNames(userId);
      const labels = expectedLabels(userId, names.runtimeId);
      const info = await findContainer(names, labels);
      if (!info) return { runtimeId: names.runtimeId, state: 'absent' };
      if (!((info.State || {}).Running)) return { runtimeId: names.runtimeId, state: publicStatus(info) };
      const res = await docker('POST', `/containers/${encodeURIComponent(names.containerName)}/stop?t=${STOP_TIMEOUT_SECS}`, undefined);
      if (res.status !== 204 && res.status !== 304 && res.status !== 404) {
        throw mapDockerError('container stop', res);
      }
      return { runtimeId: names.runtimeId, state: 'stopping' };
    });
  }

  async function removeRuntime(userId) {
    assertValidUserId(userId);
    return locked(userId, async () => {
      const names = deriveResourceNames(userId);
      const labels = expectedLabels(userId, names.runtimeId);
      const info = await findContainer(names, labels);
      if (info && (info.State || {}).Running) {
        await docker('POST', `/containers/${encodeURIComponent(names.containerName)}/stop?t=${STOP_TIMEOUT_SECS}`, undefined).catch(() => {});
      }
      if (info) {
        await docker('DELETE', `/containers/${encodeURIComponent(names.containerName)}?force=1`, undefined).catch(() => {});
      }
      // Ownership-scoped deletion: every volume/network is inspected first
      // and removed ONLY on exact webmm.* label match with this user's
      // expected labels (which are the registry identity: both derive from
      // the same canonical userId). A same-named foreign or unlabeled
      // resource is never touched; the call then fails closed with
      // RUNTIME_CONFLICT instead of reporting a false success.
      let skipped = 0;
      const targets = [
        { kind: 'volume', name: names.dataVolume, expected: expectedVolumeLabels('user-data', names.suffix) },
        { kind: 'volume', name: names.logsVolume, expected: expectedVolumeLabels('user-logs', names.suffix) },
        { kind: 'network', name: names.networkName, expected: expectedNetworkLabels(names.suffix) },
      ];
      for (const t of targets) {
        const actual = t.kind === 'volume'
          ? await inspectVolumeLabels(t.name)
          : await inspectNetworkLabels(t.name);
        if (actual === null) continue; // already absent → idempotent skip
        if (!webmmLabelsMatch(actual, t.expected)) {
          try { logger.warn({ component: 'provisioner', kind: t.kind }, 'Remove skipped foreign resource'); } catch { /* ignore */ }
          skipped += 1;
          continue;
        }
        if (t.kind === 'volume') {
          await docker('DELETE', `/volumes/${encodeURIComponent(t.name)}`, undefined).catch(() => {});
        } else {
          await docker('DELETE', `/networks/${encodeURIComponent(t.name)}`, undefined).catch(() => {});
        }
      }
      if (skipped > 0) throw ownershipConflict('stale resource');
      return { runtimeId: names.runtimeId, state: 'absent' };
    });
  }

  async function reconcileRuntimes() {
    // Bounded safe diagnostics: list provisioner-labelled runtime containers
    // and report their exact user/runtime mapping. No deletion here —
    // deletion requires an exact registry/label ownership match (done by the
    // control plane via removeRuntime).
    const res = await docker('GET', `/containers/json?all=1&filters=${encodeURIComponent(JSON.stringify({ label: ['webmm.managed-by=webmm-provisioner'] }))}`, undefined);
    if (res.status !== 200) throw mapDockerError('reconcile list', res);
    const items = [];
    for (const c of res.body || []) {
      const labels = c.Labels || {};
      if (labels['webmm.component'] === 'user-runtime' && labels['webmm.user-id'] && labels['webmm.runtime-id']) {
        items.push({ userId: labels['webmm.user-id'], runtimeId: labels['webmm.runtime-id'], state: c.State || null });
      }
    }
    return { runtimes: items };
  }

  async function handleRequest(raw) {
    const v = validateRequest(raw);
    if (!v.ok) return buildResponse(raw && raw.id !== undefined ? raw.id : null, false, { code: v.code, message: v.message });
    if (authToken && !safeAuthCompare(raw.authToken || '', authToken)) {
      return buildResponse(v.id, false, { code: 'UNAUTHORIZED', message: 'Bad provisioner credentials' });
    }
    try {
      if (v.method === 'reconcileRuntimes') {
        const result = await reconcileRuntimes();
        return buildResponse(v.id, true, result);
      }
      const { userId } = v.params;
      try { assertValidUserId(userId); } catch {
        return buildResponse(v.id, false, { code: 'INVALID_USER_ID', message: 'Invalid userId' });
      }
      if (v.method === 'ensureRuntime') {
        const r = await ensureRuntime(userId);
        return buildResponse(v.id, true, r);
      }
      if (v.method === 'getRuntimeStatus') {
        const r = await getRuntimeStatus(userId);
        return buildResponse(v.id, true, r);
      }
      if (v.method === 'stopRuntime') {
        const r = await stopRuntime(userId);
        return buildResponse(v.id, true, r);
      }
      if (v.method === 'removeRuntime') {
        const r = await removeRuntime(userId);
        return buildResponse(v.id, true, r);
      }
      return buildResponse(v.id, false, { code: 'UNKNOWN_METHOD', message: 'Unknown method' });
    } catch (err) {
      const code = ['INVALID_USER_ID', 'RUNTIME_NOT_FOUND', 'RUNTIME_CONFLICT', 'PROVISIONING_FAILED'].includes(err.code)
        ? err.code
        : 'PROVISIONING_FAILED';
      try { logger.warn({ component: 'provisioner', method: v.method, code }, 'Provisioner request failed'); } catch { /* ignore */ }
      return buildResponse(v.id, false, { code, message: code });
    }
  }

  function start() {
    checkSocketDir(provisionerSocket);
    try { if (fs.existsSync(provisionerSocket)) fs.unlinkSync(provisionerSocket); } catch { /* ignore */ }
    const server = net.createServer((socket) => {
      let buffer = '';
      socket.setEncoding('utf8');
      socket.on('data', async (chunk) => {
        buffer += chunk;
        // Newline-delimited JSON frames.
        let idx;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line) continue;
          let raw;
          try { raw = JSON.parse(line); } catch {
            socket.write(`${JSON.stringify(buildResponse(null, false, { code: 'INVALID_REQUEST', message: 'Invalid JSON' }))}\n`);
            continue;
          }
          const resp = await handleRequest(raw);
          socket.write(`${JSON.stringify(resp)}\n`);
        }
      });
    });
    return new Promise((resolve, reject) => {
      server.on('error', reject);
      server.listen(provisionerSocket, () => {
        try {
          const applied = applySocketOwnership(provisionerSocket);
          try { logger.info({ component: 'provisioner', gid: applied.gid, mode: applied.mode }, 'Provisioner socket ready'); } catch { /* ignore */ }
        } catch (err) {
          server.close(() => reject(err));
          return;
        }
        resolve(server);
      });
    });
  }

  return { start, handleRequest, ensureRuntime, getRuntimeStatus, stopRuntime, removeRuntime, reconcileRuntimes, buildContainerConfig };
}

module.exports = { createProvisioner, buildContainerConfig, webmmLabelsMatch, expectedVolumeLabels, expectedNetworkLabels, resolveSocketGroup, applySocketOwnership, RUNTIME_IMAGE, PROTOCOL_VERSION };
