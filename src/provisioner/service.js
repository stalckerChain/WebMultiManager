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
const {
  assertValidUserId,
  deriveResourceNames,
  expectedLabels,
  expectedLabelsV0,
  CONTROL_PLANE_CONTAINER_NAME,
  CONTROL_PLANE_EXPECTED_LABELS,
} = require('../control-plane/user-ids');
const { dockerRequest, inspectContainer, mapDockerError } = require('./docker');
const { deriveRuntimeApiToken, isValidRuntimeAuthKey } = require('../runtime-auth');

function getLogger() {
  try { return require('../logger').logger; } catch { return console; }
}

const RUNTIME_IMAGE = process.env.WEBMM_RUNTIME_IMAGE || 'webmm/user-runtime:wmm-20261009-03';
// Single shared catalogue source (WMM-20260929-01, host-root layout WMM-20261006-01):
// default `<WEBMM_HOST_ROOT>/automation` bind-mounted as /automation:ro into
// every user runtime AND into the control plane. An explicit
// WEBMM_AUTOMATION_ROOT override is allowed only inside WEBMM_HOST_ROOT,
// otherwise fail closed (prevents mounting arbitrary host paths).
function resolveHostRoot(env = process.env) {
  const explicit = env.WEBMM_HOST_ROOT;
  if (explicit === undefined || explicit === '') {
    throw new Error('WEBMM_HOST_ROOT is required (absolute host path of the WebMM state root), fails closed');
  }
  if (!path.isAbsolute(String(explicit))) {
    throw new Error(`WEBMM_HOST_ROOT must be an absolute path, received: "${explicit}"`);
  }
  return path.resolve(String(explicit));
}

function isPathInsideRoot(root, candidate) {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function resolveAutomationRoot(env = process.env) {
  const root = resolveHostRoot(env);
  const explicit = env.WEBMM_AUTOMATION_ROOT;
  if (explicit === undefined || explicit === '') {
    return path.join(root, 'automation');
  }
  if (!path.isAbsolute(String(explicit))) {
    throw new Error(`WEBMM_AUTOMATION_ROOT must be an absolute path, received: "${explicit}"`);
  }
  const resolved = path.resolve(String(explicit));
  if (path.resolve(resolved) !== path.resolve(root) && !isPathInsideRoot(root, resolved)) {
    throw new Error('WEBMM_AUTOMATION_ROOT must be inside WEBMM_HOST_ROOT');
  }
  return resolved;
}

function userStateDirs(root, suffix) {
  if (!/^[0-9a-f]{12}$/.test(String(suffix))) {
    throw new Error('Invalid user suffix');
  }
  const base = path.join(path.resolve(root), 'users', String(suffix));
  return {
    base,
    dataDir: path.join(base, 'data'),
    logsDir: path.join(base, 'logs'),
    configDir: path.join(base, 'config'),
  };
}
const CONFIG_ROOT = process.env.WEBMM_CONFIG_ROOT || null; // optional operator root; null → omit /config
const UID = '10001';
const BACKEND_PORT = 3000;
// Bounded Docker call timeout. Must exceed the graceful container stop budget
// (stop -t below): the Engine call returns only after the backend drains.
const TIMEOUT_MS = 45000;
const STOP_TIMEOUT_SECS = 30;
// Removal of a just-stopped browser runtime can stall on a sluggish daemon
// (D-state chain processes, storage sync): allow one patient DELETE, then a
// short bounded absence poll. Worst case stays well under the 90s
// provisioner-client budget together with create/start/connect. Bounds are
// env-overridable (same convention as MM_RUNTIME_PORT_*) for tests.
function envMs(name, def) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 0 ? v : def;
}
const REMOVE_TIMEOUT_MS = envMs('WEBMM_REMOVE_TIMEOUT_MS', 60000);
const REMOVE_ABSENCE_WAIT_MS = envMs('WEBMM_REMOVE_ABSENCE_WAIT_MS', 15000);
const REMOVE_POLL_MS = envMs('WEBMM_REMOVE_POLL_MS', 1000);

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
 * v1 contract (WMM-20260922-01 + P1 alias fix): exact v1 labels, derived
 * API_TOKEN env, deterministic unique DNS alias `runtime-<suffix>` (derived
 * server-side from the validated userId via names.suffix) on the private
 * per-user network. The shared alias `runtime` is intentionally NOT used:
 * with the multi-homed singleton attached to several user networks at once
 * Docker DNS for a shared alias returns a single ambiguous IP, so user A
 * could hit runtime B (token mismatch → 503). Unique per-user aliases keep
 * simultaneous multi-user routing deterministic.
 */
function buildContainerConfig({ names, labels, seccompJson, configBind, automationBind, apiToken, userDirs, userId, cpInternalUrl }) {
  const binds = [
    `${userDirs.dataDir}:/data`,
    `${userDirs.logsDir}:/logs`,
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
        `API_TOKEN=${apiToken}`,
        `WEBMM_USER_ID=${userId}`,
        `WEBMM_CP_INTERNAL_URL=${cpInternalUrl}`,
        // WMM-20261009-04: fixed container-side catalogue mount point. The
        // scheduler tick resolves its snapshot source from this env; without
        // it the tick falls back to <cwd>/automation (/app/automation, absent)
        // and every scheduled occurrence fails PROJECT_NOT_FOUND even though
        // /automation is bind-mounted. Not a secret, no host path — the mount
        // point is the contract. CATALOGUE (not AUTOMATION_ROOT: that is the
        // host source dir; this is the in-container mount).
        'WEBMM_CATALOGUE_ROOT=/automation',
      ],
      Entrypoint: ['/app/scripts/container-entrypoint.sh'],
      Labels: labels,
      HostConfig: {
        Binds: binds,
        // WMM-20261015-03: survive a host reboot without the provisioner
        // re-creating the runtime. Docker resurrects the container before the
        // control plane boots; reconcileOnBoot (registry = source of truth)
        // then records the already-running truth instead of recreating it.
        // unless-stopped, not always — an operator stop stays stopped.
        // Volume-init helpers below are short-lived and get no policy.
        RestartPolicy: { Name: 'unless-stopped' },
        ReadonlyRootfs: true,
        Tmpfs: {
          // WMM-20261002-01: uid/gid pin ownership to the runtime user.
          // Fresh tmpfs roots are root-owned by default; entrypoint runs as
          // multimanager and cannot chown (no CAP_CHOWN). A root-owned 755
          // $HOME/.config makes Chrome's Crashpad database unwritable:
          // the handler dies (--database error) and the browser aborts with
          // SIGTRAP ~1.7s after spawn (proven live: red container root/755,
          // green container writable). Owner-writable, always.
          '/tmp': 'rw,noexec,nosuid,uid=10001,gid=10001,size=256m',
          '/home/multimanager/.cache': 'rw,noexec,nosuid,uid=10001,gid=10001,size=64m',
          '/home/multimanager/.config': 'rw,noexec,nosuid,uid=10001,gid=10001,size=64m',
        },
        ShmSize: 256 * 1024 * 1024,
        NanoCpus: 2 * 1000 * 1000 * 1000,
        Memory: 4 * 1024 * 1024 * 1024,
        // WMM-20261002-01: 4096 pids. A cold CloakBrowser (Chromium) instance
        // is thread/process-heavy (zygote, GPU, renderers, utility); two
        // concurrent cold starts plus Xvfb/x11vnc/websockify/Python/node land
        // around 300-500 worst case. 1024 died late-run with instant start
        // failures (smoke 20261001-070146); 4096 keeps ~8x headroom while
        // staying an explicit bound. Host-specific policy, not a SLO.
        PidsLimit: 4096,
        CapDrop: ['ALL'],
        Privileged: false,
        SecurityOpt: ['no-new-privileges:true', `seccomp=${seccompJson}`],
        NetworkMode: names.networkName,
        Init: true,
        AutoRemove: false,
      },
      NetworkingConfig: {
        EndpointsConfig: { [names.networkName]: { Aliases: [`runtime-${names.suffix}`] } },
      },
    },
  };
}

function resolveBinds(names) {
  // /automation: shared trusted catalogue, read-only. Host-root layout
  // (WMM-20261006-01): per-user data/logs/config live in
  // <HOST_ROOT>/users/<suffix>/{data,logs,config} and are bind-mounted.
  // Host directories are never deleted by the provisioner.
  const root = resolveHostRoot();
  const automationRoot = resolveAutomationRoot();
  if (!fs.existsSync(automationRoot)) {
    throw new Error(`Automation catalogue root missing: ${automationRoot}`);
  }
  const userDirs = userStateDirs(root, names.suffix);
  for (const dir of [userDirs.dataDir, userDirs.logsDir, userDirs.configDir]) {
    const resolved = path.resolve(dir);
    if (!isPathInsideRoot(root, resolved)) {
      throw new Error('User state directory escapes host root');
    }
  }
  let configBind = null;
  if (fs.existsSync(userDirs.configDir)) {
    configBind = userDirs.configDir;
  }
  if (CONFIG_ROOT) {
    const candidate = path.resolve(CONFIG_ROOT, names.suffix);
    const cfgRoot = path.resolve(CONFIG_ROOT);
    const rel = path.relative(cfgRoot, candidate);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) && fs.existsSync(candidate)) {
      configBind = candidate;
    }
  }
  return { automationBind: automationRoot, configBind, hostRoot: root, userDirs };
}

function createProvisioner({ dockerSocket = '/var/run/docker.sock', provisionerSocket, authToken, seccomp, runtimeAuthKey }) {
  const logger = getLogger();
  const locks = new Map();
  const sec = seccomp || loadSeccompProfile();
  const configuredRuntimeKey = runtimeAuthKey !== undefined ? runtimeAuthKey : (process.env.WEBMM_RUNTIME_AUTH_KEY || null);

  function resolveRuntimeKey() {
    const key = configuredRuntimeKey !== null && configuredRuntimeKey !== undefined
      ? configuredRuntimeKey
      : (process.env.WEBMM_RUNTIME_AUTH_KEY || null);
    if (!isValidRuntimeAuthKey(key)) {
      const err = new Error('Provisioning failed: runtime auth key is not configured');
      err.code = 'PROVISIONING_FAILED';
      throw err;
    }
    return key;
  }

  function locked(userId, fn) {
    const prev = locks.get(userId) || Promise.resolve();
    const next = prev.then(fn, fn);
    locks.set(userId, next.catch(() => {}));
    return next;
  }

  async function docker(method, apiPath, body, timeoutMs) {
    return dockerRequest({ socketPath: dockerSocket, method, path: apiPath, body, timeoutMs: timeoutMs || TIMEOUT_MS });
  }

  function isDockerTimeout(err) {
    return !!err && (/timeout/i.test(String((err && err.message) || '')) || err.code === 'TIMEOUT' || err.code === 'UND_ERR_CONNECT_TIMEOUT');
  }

  /**
   * Remove exactly one verified-ours stopped container, tolerating a sluggish
   * daemon: after DELETE (or its client-side timeout) poll the name until it
   * is absent, bounded. Slow removal must delay — never silently skip — the
   * recreate that follows; a still-present container after the bound is a
   * hard failure, never a blind create over it (that would 409 or, worse,
   * shadow the wrong object).
   */
  async function removeVerifiedContainer(containerName) {
    const target = `/containers/${encodeURIComponent(containerName)}?force=1`;
    let res = null;
    try {
      res = await docker('DELETE', target, undefined, REMOVE_TIMEOUT_MS);
    } catch (err) {
      if (!isDockerTimeout(err)) throw err;
      res = null; // unknown server-side outcome: verify by polling below
    }
    if (res && res.status !== 204 && res.status !== 200 && res.status !== 404) {
      throw mapDockerError('container remove', res);
    }
    const deadline = Date.now() + REMOVE_ABSENCE_WAIT_MS;
    for (;;) {
      const raw = await inspectRawContainer(containerName);
      if (!raw) return;
      if (Date.now() > deadline) {
        const stuck = new Error('Container removal did not settle');
        stuck.code = 'PROVISIONING_FAILED';
        throw stuck;
      }
      await new Promise((r) => setTimeout(r, REMOVE_POLL_MS));
    }
  }

  /**
   * Verify the exact control-plane singleton by fixed name + exact labels.
   * Only this fixed name is ever inspected; browser input never contains it.
   * Same-named foreign/unlabelled container is RUNTIME_CONFLICT and is never
   * joined to a user network. Missing container is PROVISIONING_FAILED.
   */
  async function verifyControlPlaneSingleton() {
    let info;
    try {
      info = await inspectContainer(dockerSocket, CONTROL_PLANE_CONTAINER_NAME);
    } catch (err) {
      if (err.code === 'RUNTIME_NOT_FOUND') {
        const missing = new Error('Control-plane singleton is missing');
        missing.code = 'PROVISIONING_FAILED';
        throw missing;
      }
      throw err;
    }
    const cLabels = (info && info.Config && info.Config.Labels) || {};
    if (!webmmLabelsMatch(cLabels, CONTROL_PLANE_EXPECTED_LABELS)) {
      throw ownershipConflict(`control-plane singleton ${CONTROL_PLANE_CONTAINER_NAME}`);
    }
    return info;
  }

  async function inspectNetworkDetail(networkName) {
    const res = await docker('GET', `/networks/${encodeURIComponent(networkName)}`, undefined);
    if (res.status === 404) return null;
    if (res.status !== 200) throw mapDockerError('network inspect', res);
    return res.body || {};
  }

  function networkHasSingleton(networkDetail, singletonInfo) {
    if (!networkDetail) return false;
    const containers = networkDetail.Containers || {};
    const singletonId = singletonInfo && singletonInfo.Id;
    const singletonName = `/${CONTROL_PLANE_CONTAINER_NAME}`;
    for (const [id, entry] of Object.entries(containers)) {
      if (singletonId && id === singletonId) return true;
      if (entry && (entry.Name === CONTROL_PLANE_CONTAINER_NAME || entry.Name === singletonName)) return true;
    }
    return false;
  }

  async function ensureSingletonConnected(networkName) {
    const singleton = await verifyControlPlaneSingleton();
    const detail = await inspectNetworkDetail(networkName);
    if (!detail) {
      const err = new Error('User network is missing for singleton join');
      err.code = 'PROVISIONING_FAILED';
      throw err;
    }
    if (networkHasSingleton(detail, singleton)) return { connected: true, already: true };
    const res = await docker('POST', `/networks/${encodeURIComponent(networkName)}/connect`, {
      Container: CONTROL_PLANE_CONTAINER_NAME,
    });
    if (res.status === 200 || res.status === 201 || res.status === 204) {
      return { connected: true, already: false };
    }
    // Already connected surfaces as 409 on some daemons → idempotent success.
    if (res.status === 409 || res.status === 304) return { connected: true, already: true };
    throw mapDockerError('network connect control-plane', res);
  }

  async function disconnectSingletonFromNetwork(networkName) {
    // Scoped disconnect only: exact user network (labels already verified by
    // the caller) + exact verified singleton. Missing singleton/network or
    // not-attached state is an idempotent skip; foreign singleton fails
    // closed without touching anything.
    let singleton;
    try {
      singleton = await verifyControlPlaneSingleton();
    } catch (err) {
      if (err.code === 'PROVISIONING_FAILED') return { disconnected: false, reason: 'singleton-missing' };
      throw err;
    }
    const detail = await inspectNetworkDetail(networkName);
    if (!detail) return { disconnected: false, reason: 'network-absent' };
    if (!networkHasSingleton(detail, singleton)) return { disconnected: false, reason: 'not-attached' };
    const res = await docker('POST', `/networks/${encodeURIComponent(networkName)}/disconnect`, {
      Container: CONTROL_PLANE_CONTAINER_NAME,
      Force: false,
    });
    if (res.status === 200 || res.status === 204) return { disconnected: true };
    if (res.status === 404 || res.status === 409 || res.status === 304) {
      return { disconnected: false, reason: 'already-gone' };
    }
    throw mapDockerError('network disconnect control-plane', res);
  }

  async function inspectRawContainer(containerName) {
    try {
      return await inspectContainer(dockerSocket, containerName);
    } catch (err) {
      if (err.code === 'RUNTIME_NOT_FOUND') return null;
      throw err;
    }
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

  function ensureUserDirs(names) {
    // Host-root layout (WMM-20261006-01): per-user data/logs/config live in
    // <HOST_ROOT>/users/<suffix>/. Directories are created (0700 for data)
    // and reused across recreates; they are NEVER deleted by the provisioner
    // (disable/remove keeps host data). Ownership repair runs in the helper
    // below (provisioner may lack direct chown rights on some hosts).
    const root = resolveHostRoot();
    const userDirs = userStateDirs(root, names.suffix);
    for (const dir of [userDirs.dataDir, userDirs.logsDir, userDirs.configDir]) {
      const resolved = path.resolve(dir);
      if (!isPathInsideRoot(root, resolved)) {
        throw new Error('User state directory escapes host root');
      }
    }
    for (const [dir, mode] of [[userDirs.dataDir, 0o700], [userDirs.logsDir, 0o755], [userDirs.configDir, 0o755]]) {
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode });
    }
    return userDirs;
  }

  async function initializeRuntimeVolumes(names, userDirs) {
    // Host directories are created root-owned by mkdir. Prepare them through
    // a short-lived, networkless provisioner-owned helper so the actual
    // runtime never starts as root merely to repair its own storage
    // permissions.
    // Caps: CHOWN (take ownership to UID) + DAC_READ_SEARCH (list/traverse
    // the 0700 host dirs). The helper runs as container-root with ALL
    // dropped, hence without DAC_OVERRIDE — without DAC_READ_SEARCH even
    // opendir(0700-epidemic-owned dir) fails (proven live: chown exit 1
    // "cannot read directory"). Named volumes used to mask this because the
    // daemon creates their backing dirs traversable. No DAC_OVERRIDE (never
    // bypasses file permissions for reads/writes), no network, read-only
    // rootfs, removed immediately after.
    const dirs = userDirs || ensureUserDirs(names);
    const name = `${names.containerName}-volume-init`;
    const body = {
      Image: RUNTIME_IMAGE,
      User: '0:0',
      Entrypoint: ['/bin/chown'],
      Cmd: ['-R', `${UID}:${UID}`, '/data', '/logs'],
      HostConfig: {
        NetworkMode: 'none',
        ReadonlyRootfs: true,
        CapDrop: ['ALL'],
        CapAdd: ['CHOWN', 'DAC_READ_SEARCH'],
        Binds: [`${dirs.dataDir}:/data`, `${dirs.logsDir}:/logs`],
      },
      Labels: { 'webmm.managed-by': 'webmm-provisioner', 'webmm.role': 'volume-init' },
    };
    const created = await docker('POST', `/containers/create?name=${encodeURIComponent(name)}`, body);
    if (created.status !== 201) {
      try { logger.warn({ component: 'provisioner', stage: 'volume_init_create', status: created.status }, 'Volume initializer failed'); } catch { /* ignore */ }
      throw mapDockerError('volume initializer create', created);
    }
    try {
      const started = await docker('POST', `/containers/${encodeURIComponent(name)}/start`, undefined);
      if (started.status !== 204 && started.status !== 304) {
        try { logger.warn({ component: 'provisioner', stage: 'volume_init_start', status: started.status }, 'Volume initializer failed'); } catch { /* ignore */ }
        throw mapDockerError('volume initializer start', started);
      }
      const waited = await docker('POST', `/containers/${encodeURIComponent(name)}/wait`, undefined);
      if (waited.status !== 200 || !waited.body || waited.body.StatusCode !== 0) {
        try { logger.warn({ component: 'provisioner', stage: 'volume_init_wait', status: waited.status, exitCode: waited.body && waited.body.StatusCode }, 'Volume initializer failed'); } catch { /* ignore */ }
        throw Object.assign(new Error('volume initializer failed'), { code: 'PROVISIONING_FAILED' });
      }
    } finally {
      await docker('DELETE', `/containers/${encodeURIComponent(name)}?force=1`, undefined).catch(() => {});
    }
  }

  async function cleanupCreated(names, created) {
    // Best-effort removal of ONLY newly-created labelled resources.
    // Host state directories are never deleted (disable keeps data).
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
  }

  async function createV1Container({ names, labels, apiToken, userId, cpInternalUrl }) {
    const { automationBind, configBind, userDirs } = resolveBinds(names);
    const { name, body } = buildContainerConfig({
      names, labels, seccompJson: sec.json, configBind, automationBind, apiToken, userDirs, userId, cpInternalUrl,
    });
    const createRes = await docker('POST', `/containers/create?name=${encodeURIComponent(name)}`, body);
    if (createRes.status === 409) throw ownershipConflict(`container ${name}`);
    if (createRes.status !== 201) throw mapDockerError('container create', createRes);
    const info = await inspectContainer(dockerSocket, name);
    const cLabels = (info && info.Config && info.Config.Labels) || {};
    if (cLabels['webmm.user-id'] !== labels['webmm.user-id'] || cLabels['webmm.gateway-contract'] !== 'v1') {
      await docker('DELETE', `/containers/${encodeURIComponent(name)}?force=1`, undefined).catch(() => {});
      throw Object.assign(new Error('Label verification failed'), { code: 'PROVISIONING_FAILED' });
    }
    const env = (info && info.Config && info.Config.Env) || body.Env || [];
    const hasToken = Array.isArray(env) && env.some((e) => String(e).startsWith('API_TOKEN='));
    if (!hasToken) {
      await docker('DELETE', `/containers/${encodeURIComponent(name)}?force=1`, undefined).catch(() => {});
      throw Object.assign(new Error('Runtime token verification failed'), { code: 'PROVISIONING_FAILED' });
    }
    return { name, body };
  }

  async function ensureRuntime(userId) {
    assertValidUserId(userId);
    return locked(userId, async () => {
      const runtimeKey = resolveRuntimeKey();
      const apiToken = deriveRuntimeApiToken(userId, runtimeKey);
      // WMM-20261009-03: identity-env для v1 dispatch loop. Явный
      // WEBMM_CP_INTERNAL_URL из окружения provisioner имеет приоритет
      // (host-процесс dev-CP для отладки); иначе — имя контейнера CP,
      // резолвится на per-user net (CP слушает 0.0.0.0:3101).
      const cpInternalUrl = process.env.WEBMM_CP_INTERNAL_URL || 'http://webmm-control-plane:3101';
      const names = deriveResourceNames(userId);
      const labels = expectedLabels(userId, names.runtimeId);
      const labelsV0 = expectedLabelsV0(userId, names.runtimeId);
      // Singleton is verified before any Docker mutation that would join it:
      // missing → PROVISIONING_FAILED, foreign/same-named unlabelled →
      // RUNTIME_CONFLICT. Browser input never reaches this lookup.
      await verifyControlPlaneSingleton();
      const raw = await inspectRawContainer(names.containerName);
      if (raw) {
        const cLabels = (raw.Config && raw.Config.Labels) || {};
        const isV1 = webmmLabelsMatch(cLabels, labels);
        const isV0 = !isV1 && webmmLabelsMatch(cLabels, labelsV0) && !('webmm.gateway-contract' in cLabels);
        if (!isV1 && !isV0) {
          throw ownershipConflict(`container ${names.containerName}`);
        }
        if (isV1 && publicStatus(raw) === 'running') {
          await ensureSingletonConnected(names.networkName);
          return { runtimeId: names.runtimeId, state: 'running' };
        }
        if (isV1) {
          // Stopped/failed exact-owned v1 runtime: Docker `start` of a
          // stopped container reproducibly SIGTRAPs the browser chain on the
          // target host (WMM-20260925-01 restart trap, proven below product
          // control), so the stopped container is never revived. Recreate it
          // instead under the same per-user lock: exact container labels are
          // already verified (isV1); volumes and network are re-verified with
          // exact label match below and are retained, never deleted or
          // recreated here. Only this stopped container is removed; the fresh
          // one comes from the current server-owned buildContainerConfig, so
          // the full hardening contract is preserved.
          const created = { network: false, container: false };
          try {
            const n = await ensureNetwork(names);
            created.network = n.created;
            const userDirs = ensureUserDirs(names);
            await initializeRuntimeVolumes(names, userDirs);
            // No preliminary graceful stop here: the public stopRuntime path
            // already asked for one (30s grace), and a second blocking stop
            // would double the worst case toward the Docker client timeout on
            // a sluggish daemon. Force-removal covers every container state
            // (running/stopping/exited/created); browser/lease recovery is
            // owned by boot reconcile in the fresh container.
            await removeVerifiedContainer(names.containerName);
            await createV1Container({ names, labels, apiToken, userId, cpInternalUrl });
            created.container = true;
            const start = await docker('POST', `/containers/${encodeURIComponent(names.containerName)}/start`, undefined);
            if (start.status !== 204 && start.status !== 304) {
              await cleanupCreated(names, { ...created, network: false });
              throw mapDockerError('container start', start);
            }
            await ensureSingletonConnected(names.networkName);
            return { runtimeId: names.runtimeId, state: 'starting' };
          } catch (err) {
            if (err.code === 'RUNTIME_CONFLICT' || err.code === 'PROVISIONING_FAILED') throw err;
            await cleanupCreated(names, created);
            const wrapped = new Error('Provisioning failed');
            wrapped.code = 'PROVISIONING_FAILED';
            wrapped.cause = err;
            throw wrapped;
          }
        }
        // v0 → safe migration: retain host state dirs + network,
        // stop/remove ONLY its container, create v1, attach singleton.
        // Host directories are reused as-is and never deleted.
        const created = { network: false, container: false };
        try {
          const n = await ensureNetwork(names);
          created.network = n.created;
          const userDirs = ensureUserDirs(names);
          await initializeRuntimeVolumes(names, userDirs);
          if ((raw.State || {}).Running) {
            await docker('POST', `/containers/${encodeURIComponent(names.containerName)}/stop?t=${STOP_TIMEOUT_SECS}`, undefined).catch(() => {});
          }
          await docker('DELETE', `/containers/${encodeURIComponent(names.containerName)}?force=1`, undefined);
          await createV1Container({ names, labels, apiToken, userId, cpInternalUrl });
          created.container = true;
          const start = await docker('POST', `/containers/${encodeURIComponent(names.containerName)}/start`, undefined);
          if (start.status !== 204 && start.status !== 304) {
            await cleanupCreated(names, { ...created, network: false });
            throw mapDockerError('container start', start);
          }
          await ensureSingletonConnected(names.networkName);
          return { runtimeId: names.runtimeId, state: 'starting' };
        } catch (err) {
          if (err.code === 'RUNTIME_CONFLICT' || err.code === 'PROVISIONING_FAILED') throw err;
          await cleanupCreated(names, created);
          const wrapped = new Error('Provisioning failed');
          wrapped.code = 'PROVISIONING_FAILED';
          wrapped.cause = err;
          throw wrapped;
        }
      }
      // Fresh create: network + host dirs first (scoped), then v1 container.
      const created = { network: false, container: false };
      try {
        const n = await ensureNetwork(names);
        created.network = n.created;
        const userDirs = ensureUserDirs(names);
        await initializeRuntimeVolumes(names, userDirs);
        await createV1Container({ names, labels, apiToken, userId, cpInternalUrl });
        created.container = true;
        const start = await docker('POST', `/containers/${encodeURIComponent(names.containerName)}/start`, undefined);
        if (start.status !== 204 && start.status !== 304) {
          await cleanupCreated(names, { ...created, network: false });
          throw mapDockerError('container start', start);
        }
        await ensureSingletonConnected(names.networkName);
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
      const labelsV0 = expectedLabelsV0(userId, names.runtimeId);
      // Status/stop honours both v1 and registry-owned v0 (pre-migration);
      // foreign same-named containers stay untouched (treated as absent).
      let info = await findContainer(names, labels);
      if (!info) {
        const raw = await inspectRawContainer(names.containerName);
        if (raw) {
          const cLabels = (raw.Config && raw.Config.Labels) || {};
          if (webmmLabelsMatch(cLabels, labelsV0) && !('webmm.gateway-contract' in cLabels)) {
            info = raw;
          }
        }
      }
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
      const labelsV0 = expectedLabelsV0(userId, names.runtimeId);
      let info = await findContainer(names, labels);
      if (!info) {
        const raw = await inspectRawContainer(names.containerName);
        if (raw) {
          const cLabels = (raw.Config && raw.Config.Labels) || {};
          if (webmmLabelsMatch(cLabels, labelsV0) && !('webmm.gateway-contract' in cLabels)) {
            info = raw;
          } else if (raw) {
            // Same-named foreign container exists: never touch it, but still
            // enforce scoped volume/network ownership below (fails closed).
            info = null;
            const foreignLabels = (raw.Config && raw.Config.Labels) || {};
            if (!webmmLabelsMatch(foreignLabels, labels) && !webmmLabelsMatch(foreignLabels, labelsV0)) {
              // Mark conflict early after scoped checks below; keep raw for
              // collision signalling without touching the container itself.
            }
          }
        }
      }
      if (info && (info.State || {}).Running) {
        await docker('POST', `/containers/${encodeURIComponent(names.containerName)}/stop?t=${STOP_TIMEOUT_SECS}`, undefined).catch(() => {});
      }
      if (info) {
        await docker('DELETE', `/containers/${encodeURIComponent(names.containerName)}?force=1`, undefined).catch(() => {});
      }
      // Ownership-scoped deletion: only the exact user network is removed on
      // exact webmm.* label match. Host state directories
      // (<HOST_ROOT>/users/<suffix>) are NEVER deleted (disable keeps data).
      let skipped = 0;
      const targets = [
        { kind: 'network', name: names.networkName, expected: expectedNetworkLabels(names.suffix) },
      ];
      // Disconnect the exact verified singleton from the exact user network
      // BEFORE deleting that network. Foreign networks are never touched:
      // the network name is derived (not caller-supplied) and its labels
      // must match this user's expected labels first.
      try {
        const netActual = await inspectNetworkLabels(names.networkName);
        if (netActual !== null && webmmLabelsMatch(netActual, expectedNetworkLabels(names.suffix))) {
          await disconnectSingletonFromNetwork(names.networkName).catch((err) => {
            if (err.code === 'RUNTIME_CONFLICT') throw err;
            // Missing singleton / not-attached → idempotent skip.
          });
        }
      } catch (err) {
        if (err.code === 'RUNTIME_CONFLICT') throw err;
        // Network absent → nothing to disconnect; continue to scoped delete.
      }
      for (const t of targets) {
        const actual = await inspectNetworkLabels(t.name);
        if (actual === null) continue; // already absent → idempotent skip
        if (!webmmLabelsMatch(actual, t.expected)) {
          try { logger.warn({ component: 'provisioner', kind: t.kind }, 'Remove skipped foreign resource'); } catch { /* ignore */ }
          skipped += 1;
          continue;
        }
        await docker('DELETE', `/networks/${encodeURIComponent(t.name)}`, undefined).catch(() => {});
      }
      if (skipped > 0) throw ownershipConflict('stale resource');
      return { runtimeId: names.runtimeId, state: 'absent' };
    });
  }

  async function reconcileRuntimes() {
    // Bounded diagnostics + safe singleton re-attachment (P1 fix).
    // Never creates/removes runtimes; deletion stays behind the exact
    // registry/label ownership match in removeRuntime. For every exact v1
    // managed runtime (exact webmm.* labels + derived container/network names
    // matching the userId in labels) the singleton attachment to its exact
    // labelled network is restored (idempotent) — this is what heals routing
    // after a control-plane replacement/restart. Missing/foreign singleton
    // fails closed: no other container is ever attached. Foreign, unlabelled
    // or divergent resources are never listed as owned and never touched.
    // v0 runtimes are listed for diagnostics but not joined (no gateway use;
    // migration via ensureRuntime joins after recreation).
    //
    // DNS note: with unique per-user aliases (`runtime-<suffix>`) simultaneous
    // attachment to many user networks is deterministic — each network carries
    // a distinct alias, so re-attaching everywhere cannot misroute.
    const res = await docker('GET', `/containers/json?all=1&filters=${encodeURIComponent(JSON.stringify({ label: ['webmm.managed-by=webmm-provisioner'] }))}`, undefined);
    if (res.status !== 200) throw mapDockerError('reconcile list', res);
    const items = [];
    const ownedV1 = [];
    for (const c of res.body || []) {
      const labels = c.Labels || {};
      if (labels['webmm.component'] !== 'user-runtime' || !labels['webmm.user-id'] || !labels['webmm.runtime-id']) continue;
      const userId = labels['webmm.user-id'];
      let names = null;
      try {
        const { deriveResourceNames: derive } = require('../control-plane/user-ids');
        names = derive(userId);
      } catch { continue; }
      if (labels['webmm.runtime-id'] !== names.runtimeId) continue;
      const v1 = expectedLabels(userId, names.runtimeId);
      const v0 = expectedLabelsV0(userId, names.runtimeId);
      const isV1 = webmmLabelsMatch(labels, v1);
      const isV0 = !isV1 && webmmLabelsMatch(labels, v0) && !('webmm.gateway-contract' in labels);
      if (!isV1 && !isV0) continue;
      // Container name must equal the derived name; otherwise it is not the
      // exact managed resource for this user (never attach on mismatch).
      const cNames = Array.isArray(c.Names) ? c.Names.map((n) => String(n).replace(/^\//, '')) : [];
      if (cNames.length > 0 && !cNames.includes(names.containerName)) continue;
      items.push({ userId: labels['webmm.user-id'], runtimeId: labels['webmm.runtime-id'], state: c.State || null });
      if (isV1) ownedV1.push(names);
    }
    // Restore singleton attachment to every exact v1 network (best-effort,
    // scoped, idempotent). Missing/foreign singleton → fail closed with
    // diagnostics only.
    try {
      await verifyControlPlaneSingleton();
    } catch {
      return { runtimes: items };
    }
    for (const names of ownedV1) {
      try {
        const detail = await inspectNetworkDetail(names.networkName);
        if (!detail) continue;
        if (!webmmLabelsMatch(detail.Labels || {}, expectedNetworkLabels(names.suffix))) continue;
        await ensureSingletonConnected(names.networkName);
      } catch { /* per-network best effort; diagnostics still returned */ }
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
      // Sanitized failure detail: derived resource names carry a user
      // correlator suffix, so hex suffixes are redacted before logging.
      // The direct cause is included (same redaction): without it a wrapped
      // Docker failure is indistinguishable in forensics.
      let detail = '';
      try {
        const raw = String((err && err.message) || '')
          + (err && err.cause && err.cause.message ? ` | caused by: ${err.cause.message}` : '');
        detail = raw.replace(/webmm-(?:runtime-|net-)?[0-9a-f]{8,}/g, 'webmm-<redacted>').slice(0, 300);
      } catch { /* keep detail empty */ }
      try { logger.warn({ component: 'provisioner', method: v.method, code, detail }, 'Provisioner request failed'); } catch { /* ignore */ }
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

  return { start, handleRequest, ensureRuntime, getRuntimeStatus, stopRuntime, removeRuntime, reconcileRuntimes, buildContainerConfig, verifyControlPlaneSingleton, ensureSingletonConnected, disconnectSingletonFromNetwork };
}

module.exports = { createProvisioner, buildContainerConfig, webmmLabelsMatch, expectedNetworkLabels, resolveSocketGroup, applySocketOwnership, resolveAutomationRoot, resolveHostRoot, userStateDirs, RUNTIME_IMAGE, PROTOCOL_VERSION, CONTROL_PLANE_CONTAINER_NAME, CONTROL_PLANE_EXPECTED_LABELS };
