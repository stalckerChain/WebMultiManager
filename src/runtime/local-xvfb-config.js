'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULTS = Object.freeze({
  xvfbBin: 'Xvfb',
  x11vncBin: 'x11vnc',
  websockifyBin: 'websockify',
  displayMin: 99,
  displayMax: 199,
  portMin: 13000,
  portMax: 13999,
  screen: '1280x800x24',
  startTimeoutMs: 30000,
  stopTimeoutMs: 15000,
  chainAttempts: 3,
});

const SCREEN_RE = /^(\d+)x(\d+)x(\d+)$/;
const MAX_ALLOC_ATTEMPTS = 64;

function _parseIntEnv(value, fallback) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const n = Number.parseInt(String(value), 10);
  return Number.isNaN(n) ? NaN : n;
}

function _parsePositiveIntEnv(value, fallback) {
  return _parseIntEnv(value, fallback);
}

/**
 * Validate screen spec `WIDTHxHEIGHTxDEPTH`.
 * Returns normalized spec or throws.
 */
function validateScreenSpec(screen) {
  const m = SCREEN_RE.exec(String(screen || ''));
  if (!m) {
    throw new Error(
      `Invalid MM_XVFB_SCREEN: expected WIDTHxHEIGHTxDEPTH, got ${JSON.stringify(screen)}`,
    );
  }
  const w = Number.parseInt(m[1], 10);
  const h = Number.parseInt(m[2], 10);
  const d = Number.parseInt(m[3], 10);
  if (!(w >= 320 && w <= 8192 && h >= 200 && h <= 4320 && (d === 16 || d === 24 || d === 32))) {
    throw new Error(`Invalid MM_XVFB_SCREEN out of range: ${JSON.stringify(screen)}`);
  }
  return `${w}x${h}x${d}`;
}

/**
 * Resolve and validate LocalXvfbRuntime configuration from env-like object.
 * Never reads user-controlled paths; values are server deployment config only.
 *
 * @param {Object} [env] - defaults to process.env
 * @returns {Object} frozen validated config
 * @throws {Error} on invalid values (message contains no secrets)
 */
function resolveLocalXvfbConfig(env) {
  const source = env || process.env || {};
  const get = (k) => source[k];

  const xvfbBin = String(get('MM_XVFB_BIN') || DEFAULTS.xvfbBin);
  const x11vncBin = String(get('MM_X11VNC_BIN') || DEFAULTS.x11vncBin);
  const websockifyBin = String(get('MM_WEBSOCKIFY_BIN') || DEFAULTS.websockifyBin);

  const displayMin = _parseIntEnv(get('MM_XVFB_DISPLAY_MIN'), DEFAULTS.displayMin);
  const displayMax = _parseIntEnv(get('MM_XVFB_DISPLAY_MAX'), DEFAULTS.displayMax);
  const portMin = _parseIntEnv(get('MM_RUNTIME_PORT_MIN'), DEFAULTS.portMin);
  const portMax = _parseIntEnv(get('MM_RUNTIME_PORT_MAX'), DEFAULTS.portMax);
  const screen = String(get('MM_XVFB_SCREEN') || DEFAULTS.screen);
  const startTimeoutMs = _parsePositiveIntEnv(get('MM_RUNTIME_START_TIMEOUT_MS'), DEFAULTS.startTimeoutMs);
  const stopTimeoutMs = _parsePositiveIntEnv(get('MM_RUNTIME_STOP_TIMEOUT_MS'), DEFAULTS.stopTimeoutMs);
  const chainAttempts = _parsePositiveIntEnv(get('MM_RUNTIME_CHAIN_ATTEMPTS'), DEFAULTS.chainAttempts);

  for (const [name, v] of [
    ['MM_XVFB_DISPLAY_MIN', displayMin],
    ['MM_XVFB_DISPLAY_MAX', displayMax],
    ['MM_RUNTIME_PORT_MIN', portMin],
    ['MM_RUNTIME_PORT_MAX', portMax],
    ['MM_RUNTIME_START_TIMEOUT_MS', startTimeoutMs],
    ['MM_RUNTIME_STOP_TIMEOUT_MS', stopTimeoutMs],
    ['MM_RUNTIME_CHAIN_ATTEMPTS', chainAttempts],
  ]) {
    if (!Number.isInteger(v)) {
      throw new Error(`Invalid ${name}: expected integer`);
    }
  }
  if (displayMin < 1 || displayMax > 65535 || displayMin > displayMax) {
    throw new Error('Invalid display range: require 1 <= MM_XVFB_DISPLAY_MIN <= MM_XVFB_DISPLAY_MAX <= 65535');
  }
  if (portMin < 1024 || portMax > 65535 || portMin > portMax) {
    throw new Error('Invalid port range: require 1024 <= MM_RUNTIME_PORT_MIN <= MM_RUNTIME_PORT_MAX <= 65535');
  }
  if (startTimeoutMs <= 0 || startTimeoutMs > 300000) {
    throw new Error('Invalid MM_RUNTIME_START_TIMEOUT_MS: require 1..300000');
  }
  if (stopTimeoutMs <= 0 || stopTimeoutMs > 120000) {
    throw new Error('Invalid MM_RUNTIME_STOP_TIMEOUT_MS: require 1..120000');
  }
  if (chainAttempts < 1 || chainAttempts > 10) {
    throw new Error('Invalid MM_RUNTIME_CHAIN_ATTEMPTS: require 1..10');
  }
  const normalizedScreen = validateScreenSpec(screen);
  for (const [name, v] of [['MM_XVFB_BIN', xvfbBin], ['MM_X11VNC_BIN', x11vncBin], ['MM_WEBSOCKIFY_BIN', websockifyBin]]) {
    if (!v || /[\s;"'`$\\]/.test(v) && v.includes(' ')) {
      throw new Error(`Invalid ${name}: must be a binary name or absolute path without shell metacharacters`);
    }
    if (/[;&|`$]/.test(v)) {
      throw new Error(`Invalid ${name}: shell metacharacters are forbidden`);
    }
  }

  return Object.freeze({
    xvfbBin,
    x11vncBin,
    websockifyBin,
    displayMin,
    displayMax,
    portMin,
    portMax,
    screen: normalizedScreen,
    startTimeoutMs,
    stopTimeoutMs,
    chainAttempts,
    maxAllocAttempts: MAX_ALLOC_ATTEMPTS,
  });
}

/**
 * Check that a binary exists and is executable.
 * Absolute paths are checked directly; bare names are resolved via PATH.
 * @param {string} bin
 * @returns {boolean}
 */
function isExecutable(bin) {
  try {
    if (path.isAbsolute(bin)) {
      fs.accessSync(bin, fs.constants.X_OK);
      return true;
    }
    const pathDirs = String(process.env.PATH || '/usr/bin:/bin').split(path.delimiter);
    for (const dir of pathDirs) {
      try {
        fs.accessSync(path.join(dir, bin), fs.constants.X_OK);
        return true;
      } catch { /* try next */ }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Preflight: platform + config validity + executables + browser binary.
 * Performs no spawn and no registry reservation.
 * Returns { ok, errors } where errors are safe codes (no paths/credentials).
 *
 * @param {Object} [deps]
 * @param {Object} [deps.config]
 * @param {string} [deps.platform] - defaults to process.platform
 * @param {string|null} [deps.browserPath]
 * @param {Function} [deps.isExecutable] - injectable for tests
 * @returns {{ok: boolean, errors: string[]}}
 */
function preflightLocalXvfb(deps = {}) {
  const errors = [];
  const platform = deps.platform || process.platform;
  if (platform !== 'linux') {
    errors.push('UNSUPPORTED_PLATFORM');
    return { ok: false, errors };
  }
  const config = deps.config || resolveLocalXvfbConfig();
  const checkExec = deps.isExecutable || isExecutable;
  if (!checkExec(config.xvfbBin)) errors.push('XVFB_NOT_EXECUTABLE');
  if (!checkExec(config.x11vncBin)) errors.push('X11VNC_NOT_EXECUTABLE');
  if (!checkExec(config.websockifyBin)) errors.push('WEBSOCKIFY_NOT_EXECUTABLE');
  const browserPath = deps.browserPath !== undefined ? deps.browserPath : null;
  if (browserPath !== null && browserPath !== undefined) {
    if (!path.isAbsolute(browserPath)) {
      errors.push('BROWSER_PATH_NOT_ABSOLUTE');
    } else {
      const browserCheck = deps.isBrowserExecutable || isExecutable;
      if (!browserCheck(browserPath)) errors.push('BROWSER_NOT_EXECUTABLE');
    }
  }
  const rangeSize = config.portMax - config.portMin + 1;
  if (rangeSize < 3) {
    errors.push('PORT_RANGE_TOO_SMALL');
  }
  return { ok: errors.length === 0, errors };
}

module.exports = {
  DEFAULTS,
  MAX_ALLOC_ATTEMPTS,
  resolveLocalXvfbConfig,
  validateScreenSpec,
  isExecutable,
  preflightLocalXvfb,
};
