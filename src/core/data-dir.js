const path = require('path');

const DATA_DIR_ENV = 'MULTIMANAGER_DATA_DIR';
const APP_NAME = 'MultiManager';

function isTestRuntime() {
  return Boolean(process.env.VITEST) || process.env.MULTIMANAGER_TEST_ISOLATION === '1';
}

function isPathInside(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function samePath(left, right) {
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function assertSafeTestDataDir(overrideDir) {
  if (!isTestRuntime()) return;

  if (typeof overrideDir !== 'string' || overrideDir === '' || !path.isAbsolute(overrideDir)) {
    throw new Error(
      `Test runtime requires absolute MULTIMANAGER_DATA_DIR. Received: "${overrideDir}". ` +
      'Ensure Vitest setupFiles includes tests/setup/test-data-isolation.setup.js'
    );
  }

  const resolvedOverride = path.resolve(overrideDir);
  const tmpDir = path.resolve(require('os').tmpdir());
  if (!isPathInside(tmpDir, resolvedOverride)) {
    throw new Error(
      `Test MULTIMANAGER_DATA_DIR "${resolvedOverride}" must be inside system temp "${tmpDir}" ` +
      'to avoid production data.'
    );
  }

  // A valid override must remain usable even in a deliberately sanitized child
  // environment where no production home is available. If a fallback exists,
  // however, an exact collision is always rejected.
  try {
    const fallbackDir = path.resolve(getFallbackDataDir());
    if (samePath(resolvedOverride, fallbackDir)) {
      throw new Error(
        `Test data dir resolves to production fallback "${fallbackDir}". ` +
        'This would overwrite user data. Set MULTIMANAGER_DATA_DIR to a unique temp directory.'
      );
    }
  } catch (error) {
    if (/resolves to production fallback/.test(error.message)) throw error;
  }
}

function firstAbsoluteCandidate(candidates) {
  return candidates.find((candidate) => typeof candidate === 'string' && candidate !== '' && path.isAbsolute(candidate));
}

function getFallbackDataDir() {
  const platform = process.platform;

  if (platform === 'win32') {
    const appData = firstAbsoluteCandidate([process.env.APPDATA]);
    if (appData) {
      return path.join(appData, APP_NAME);
    }
    const home = firstAbsoluteCandidate([process.env.HOME, process.env.USERPROFILE]);
    if (home) {
      return path.join(home, 'AppData', 'Roaming', APP_NAME);
    }
    throw new Error('Unable to determine user data directory: APPDATA, HOME, and USERPROFILE contain no absolute path');
  }

  if (platform === 'darwin') {
    const home = firstAbsoluteCandidate([process.env.HOME, process.env.USERPROFILE]);
    if (home) {
      return path.join(home, 'Library', 'Application Support', APP_NAME);
    }
    throw new Error('Unable to determine user data directory: HOME and USERPROFILE contain no absolute path');
  }

  const home = firstAbsoluteCandidate([process.env.HOME, process.env.USERPROFILE]);
  if (home) {
    return path.join(home, '.config', APP_NAME);
  }
  throw new Error('Unable to determine user data directory: HOME and USERPROFILE contain no absolute path');
}

function getDataDir() {
  const overrideDir = process.env[DATA_DIR_ENV];
  if (overrideDir !== undefined) {
    if (overrideDir === '' || typeof overrideDir !== 'string' || !path.isAbsolute(overrideDir)) {
      throw new Error(`MULTIMANAGER_DATA_DIR must be an absolute path, received: "${overrideDir}"`);
    }
    assertSafeTestDataDir(overrideDir);
    return path.resolve(overrideDir);
  }

  // This check deliberately precedes fallback resolution: test entry points must
  // fail before any caller can touch the production data tree.
  assertSafeTestDataDir(overrideDir);

  return getFallbackDataDir();
}

module.exports = { getDataDir, getFallbackDataDir, assertSafeTestDataDir, isTestRuntime, DATA_DIR_ENV, APP_NAME };
