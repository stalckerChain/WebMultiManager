'use strict';

/**
 * Host development stand launcher (no Docker daemon required).
 *
 * Starts, in order:
 *   1. control plane -> `node scripts/webmm-control-plane.js` on loopback:3101.
 *      Bootstrap runs before listen, so once /health answers the admin user
 *      exists in the CP DB — and only then do we know the real userId to bind
 *      the runtime to (production parity: the provisioner injects
 *      WEBMM_USER_ID=<userId> and derives the container API_TOKEN for it).
 *   2. user runtime  -> `node src/index.js` on loopback:3000 with the HMAC
 *      token derived for THAT userId and its own SQLite under
 *      WEBMM_HOST_ROOT/users/dev/data.
 *   3. registry      -> ensureRow + setState('running') in the CP DB: the
 *      stand has no provisioner/reconcile to register the runtime, and
 *      requireRunningRegistry gates every profile request on that row.
 *   4. Vite dev server for the Vue GUI, proxying /api to the control plane
 *
 * Everything is loopback-only and uses generated disposable secrets written to
 * a gitignored state dir. No production paths (/srv, /run/webmm, /etc/webmm)
 * are touched and no host Docker resource is created. Single-user stand:
 * only the bootstrap admin gets a runtime (extra CP users have no
 * provisioner and stay 409 RUNTIME_NOT_READY by design).
 *
 * Host prerequisites for the browser chain (checked at startup, warned when
 * missing — profiles work without them, browser start does not):
 *   Xvfb, x11vnc, websockify  -> on PATH (pacman -S xorg-server-xvfb x11vnc;
 *                                 AUR websockify)
 *   CloakBrowser              -> ~/.cloakbrowser/chromium-<ver>/chrome
 *                                 (npx -y cloakbrowser@0.5.10 install — the
 *                                 same pin the production Dockerfile uses)
 */

const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const http = require('http');

const REPO = path.resolve(__dirname, '..');
const STATE_DIR = process.env.WEBMM_STAND_DIR || path.join(REPO, '.stand');
const HOST_ROOT = process.env.WEBMM_STAND_HOST_ROOT || path.join(STATE_DIR, 'root');
const CP_PORT = Number(process.env.WEBMM_STAND_CP_PORT || 3101);
const RUNTIME_PORT = Number(process.env.WEBMM_STAND_RUNTIME_PORT || 3000);
const GUI_PORT = Number(process.env.WEBMM_STAND_GUI_PORT || 5173);
const LOG_DIR = path.join(STATE_DIR, 'logs');
const CP_DB_PATH = path.join(HOST_ROOT, 'control-plane', 'control-plane.db');
const CREDENTIALS_PATH = path.join(STATE_DIR, 'credentials.txt');

const children = [];

function log(name, message) {
  process.stdout.write(`[stand:${name}] ${message}\n`);
}

function waitFor(url, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const req = http.get(url, (res) => {
        res.resume();
        resolve(true);
      });
      req.on('error', () => {
        if (Date.now() > deadline) return reject(new Error(`${label} did not become ready: ${url}`));
        setTimeout(attempt, 250);
      });
    };
    attempt();
  });
}

function start(name, command, args, env, logFile, cwd = REPO) {
  fs.mkdirSync(LOG_DIR, { recursive: true, mode: 0o700 });
  const out = fs.openSync(logFile, 'a');
  const child = spawn(command, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', out, out],
    detached: false,
  });
  children.push({ name, child });
  child.on('exit', (code, signal) => {
    log(name, `exited code=${code} signal=${signal}`);
  });
  return child;
}

function stopAll() {
  for (const { name, child } of children) {
    try { process.kill(-child.pid, 'SIGTERM'); } catch {
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
    }
    log(name, 'stopped');
  }
  children.length = 0;
}

/** Read the bootstrap admin userId from the CP DB (created before listen). */
function readAdminUserId() {
  const Database = require('better-sqlite3');
  const db = new Database(CP_DB_PATH, { readonly: true, fileMustExist: true });
  try {
    const row = db.prepare("SELECT user_id FROM cp_users WHERE role = 'admin' ORDER BY rowid LIMIT 1").get();
    if (!row) throw new Error('no admin user in control-plane DB');
    return row.user_id;
  } finally {
    db.close();
  }
}

/**
 * Register the running runtime for the admin — the stand has no provisioner,
 * so nothing else writes the row that requireRunningRegistry checks.
 * Same module the provisioner/reconcile uses; WAL + busyTimeout makes the
 * concurrent write against the live CP process safe.
 */
function registerRunningRuntime(userId) {
  const Database = require('better-sqlite3');
  const registry = require(path.join(REPO, 'src/control-plane/registry'));
  const db = new Database(CP_DB_PATH);
  try {
    db.pragma('busy_timeout = 5000');
    registry.setState(db, userId, 'running');
  } finally {
    db.close();
  }
}

/**
 * The bootstrap password persists with the CP DB: ensureBootstrapAdmin
 * no-ops when users exist, so regenerating the password here would write a
 * credentials file that no longer matches the hash in the DB. Reuse the one
 * already on disk; generate only on a fresh state dir.
 */
function resolveBootstrapPassword() {
  if (process.env.WEBMM_STAND_ADMIN_PASSWORD) return process.env.WEBMM_STAND_ADMIN_PASSWORD;
  if (fs.existsSync(CREDENTIALS_PATH)) {
    const match = /^admin password:\s*(\S+)/m.exec(fs.readFileSync(CREDENTIALS_PATH, 'utf8'));
    if (match) return match[1];
  }
  return crypto.randomBytes(18).toString('hex').padEnd(12, 'x');
}

/**
 * Report host prerequisites for the browser chain. LocalXvfbRuntime spawns
 * Xvfb/x11vnc/websockify by name from PATH and the lifecycle resolver reads
 * ~/.cloakbrowser/chromium-<ver>/chrome. Missing pieces do not block the stand
 * (profile CRUD still works) but browser start would fail — say it loudly.
 */
function checkBrowserPrereqs() {
  const missing = [];
  for (const bin of ['Xvfb', 'x11vnc', 'websockify']) {
    const found = String(process.env.PATH || '').split(path.delimiter).some((dir) => {
      try { fs.accessSync(path.join(dir, bin), fs.constants.X_OK); return true; } catch { return false; }
    });
    if (!found) missing.push(bin);
  }
  const cacheDir = path.join(process.env.HOME || '', '.cloakbrowser');
  let chrome = false;
  try {
    chrome = fs.readdirSync(cacheDir)
      .filter((d) => d.startsWith('chromium-'))
      .some((d) => { try { fs.accessSync(path.join(cacheDir, d, 'chrome'), fs.constants.X_OK); return true; } catch { return false; } });
  } catch { /* no cache dir */ }
  if (!chrome) missing.push('CloakBrowser (~/.cloakbrowser/chromium-*/chrome)');
  if (missing.length > 0) {
    log('stand', `WARNING: browser prerequisites missing: ${missing.join(', ')}`);
    log('stand', '  install: sudo pacman -S xorg-server-xvfb x11vnc && yay -S websockify');
    log('stand', '           npx -y cloakbrowser@0.5.10 install');
  } else {
    log('stand', 'browser prerequisites: Xvfb, x11vnc, websockify, CloakBrowser — OK');
  }
}

async function main() {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(HOST_ROOT, 'control-plane'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(HOST_ROOT, 'automation'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(LOG_DIR, { recursive: true, mode: 0o700 });

  const runtimeDataDir = path.join(HOST_ROOT, 'users', 'dev', 'data');
  fs.mkdirSync(runtimeDataDir, { recursive: true, mode: 0o700 });

  // Disposable secrets, regenerated per stand start and never committed.
  const runtimeAuthKey = crypto.randomBytes(32).toString('hex');
  const provisionerToken = crypto.randomBytes(24).toString('hex');
  const bootstrapPassword = resolveBootstrapPassword();

  const common = {
    WEBMM_HOST_ROOT: HOST_ROOT,
    WEBMM_AUTOMATION_ROOT: path.join(HOST_ROOT, 'automation'),
    WEBMM_CATALOGUE_ROOT: path.join(REPO, 'automation'),
    WEBMM_CP_POLICY_PATH: path.join(HOST_ROOT, 'control-plane', 'policy', 'enabled-projects.txt'),
    WEBMM_PROVISIONER_TOKEN: provisionerToken,
    WEBMM_RUNTIME_AUTH_KEY: runtimeAuthKey,
    WEBMM_CP_PUBLIC_ORIGIN: `http://127.0.0.1:${GUI_PORT}`,
    WEBMM_CP_DEV_MODE: 'true',
    WEBMM_DEV_RUNTIME_URL: `http://127.0.0.1:${RUNTIME_PORT}`,
    // Scheduler v1 needs identity-env; the host stand has no arbiter peer, so
    // it stays off rather than polling a non-existent control-plane internal API.
    WEBMM_SCHEDULER_V1_ENABLED: '0',
  };

  log('stand', `state dir: ${STATE_DIR}`);
  log('stand', `host root: ${HOST_ROOT}`);
  checkBrowserPrereqs();

  // 1. Control plane first: bootstrap + reconcile run before listen, so a
  //    healthy /health means the admin user already exists.
  start(
    'control-plane',
    process.execPath,
    [path.join(REPO, 'scripts/webmm-control-plane.js')],
    {
      ...common,
      WEBMM_CP_HOST: '127.0.0.1',
      WEBMM_CP_PORT: String(CP_PORT),
      WEBMM_CP_DB_PATH: CP_DB_PATH,
      WEBMM_BOOTSTRAP_ADMIN_LOGIN: 'admin',
      WEBMM_BOOTSTRAP_ADMIN_PASSWORD: bootstrapPassword,
      WEBMM_PROVISIONER_SOCKET: path.join(STATE_DIR, 'provisioner.sock'),
    },
    path.join(LOG_DIR, 'control-plane.log'),
  );

  await waitFor(`http://127.0.0.1:${CP_PORT}/health`, 30000, 'control plane');
  log('control-plane', `ready on http://127.0.0.1:${CP_PORT}`);

  // 2. Bind the runtime to the actual admin userId: the gateway derives the
  //    bearer from it, so the runtime must present the very same token.
  const adminUserId = readAdminUserId();
  const derivedToken = require(path.join(REPO, 'src/runtime-auth')).deriveRuntimeApiToken(adminUserId, runtimeAuthKey);
  log('stand', `admin userId: ${adminUserId}`);

  start(
    'runtime',
    process.execPath,
    [path.join(REPO, 'src/index.js'), `--port=${RUNTIME_PORT}`, `--api-token=${derivedToken}`],
    {
      ...common,
      MULTIMANAGER_DATA_DIR: runtimeDataDir,
      PORT: String(RUNTIME_PORT),
      MM_LISTEN_HOST: '127.0.0.1',
      API_TOKEN: derivedToken,
      WEBMM_USER_ID: adminUserId,
    },
    path.join(LOG_DIR, 'runtime.log'),
  );

  await waitFor(`http://127.0.0.1:${RUNTIME_PORT}/health`, 30000, 'user runtime');
  log('runtime', `ready on http://127.0.0.1:${RUNTIME_PORT}`);

  // 3. Register the runtime as running for the admin.
  registerRunningRuntime(adminUserId);
  log('stand', 'registry: runtime registered as running for admin');

  const guiNodeModules = path.join(REPO, 'gui/node_modules/.bin/vite');
  if (fs.existsSync(guiNodeModules)) {
    start(
      'gui',
      process.execPath,
      [path.join(REPO, 'gui/node_modules/vite/bin/vite.js'), '--port', String(GUI_PORT), '--strictPort'],
      { ...common, WEBMM_DEV_CONTROL_PLANE_URL: `http://127.0.0.1:${CP_PORT}` },
      path.join(LOG_DIR, 'gui.log'),
      path.join(REPO, 'gui'),
    );
    await waitFor(`http://127.0.0.1:${GUI_PORT}/`, 30000, 'Vite GUI');
    log('gui', `ready on http://127.0.0.1:${GUI_PORT}`);
  } else {
    log('gui', 'skipped: gui/node_modules missing (run `npm --prefix gui ci`)');
  }

  fs.writeFileSync(
    CREDENTIALS_PATH,
    [
      `admin login:    admin`,
      `admin password: ${bootstrapPassword}`,
      `admin userId:   ${adminUserId}`,
      `runtime token:  ${derivedToken}`,
      `master key:     ${runtimeAuthKey}`,
      `web UI:         http://127.0.0.1:${GUI_PORT}/`,
      '',
    ].join('\n'),
    { mode: 0o600 },
  );

  process.stdout.write('\n=== WebMM host stand ===\n');
  process.stdout.write(`Web UI:          http://127.0.0.1:${GUI_PORT}/\n`);
  process.stdout.write(`Control plane:   http://127.0.0.1:${CP_PORT}/health\n`);
  process.stdout.write(`User runtime:    http://127.0.0.1:${RUNTIME_PORT}/health\n`);
  process.stdout.write(`Login:           admin / ${bootstrapPassword}\n`);
  process.stdout.write(`Logs:            ${LOG_DIR}\n`);
  process.stdout.write('Press Ctrl+C to stop all three processes.\n\n');
}

process.on('SIGINT', () => { stopAll(); process.exit(0); });
process.on('SIGTERM', () => { stopAll(); process.exit(0); });

main().catch((err) => {
  process.stderr.write(`stand failed: ${err.message}\n`);
  stopAll();
  process.exit(1);
});
