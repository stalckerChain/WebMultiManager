const path = require('path');

const DATA_DIR_ENV = 'MULTIMANAGER_DATA_DIR';
const APP_NAME = 'MultiManager';

function getFallbackDataDir() {
  const platform = process.platform;

  if (platform === 'win32') {
    const appData = process.env.APPDATA;
    if (appData !== undefined && appData !== '') {
      if (!path.isAbsolute(appData)) {
        throw new Error(`APPDATA must be an absolute path, received: "${appData}"`);
      }
      return path.join(appData, APP_NAME);
    }
    const home = process.env.HOME || process.env.USERPROFILE;
    if (home !== undefined && home !== '' && path.isAbsolute(home)) {
      return path.join(home, 'AppData', 'Roaming', APP_NAME);
    }
    throw new Error('Unable to determine user data directory: APPDATA and HOME/USERPROFILE are not set to absolute paths');
  }

  if (platform === 'darwin') {
    const home = process.env.HOME || process.env.USERPROFILE;
    if (home !== undefined && home !== '' && path.isAbsolute(home)) {
      return path.join(home, 'Library', 'Application Support', APP_NAME);
    }
    throw new Error('Unable to determine user data directory: HOME/USERPROFILE is not set to an absolute path');
  }

  const home = process.env.HOME || process.env.USERPROFILE;
  if (home !== undefined && home !== '' && path.isAbsolute(home)) {
    return path.join(home, '.config', APP_NAME);
  }
  throw new Error('Unable to determine user data directory: HOME/USERPROFILE is not set to an absolute path');
}

function getDataDir() {
  const overrideDir = process.env[DATA_DIR_ENV];
  if (overrideDir !== undefined) {
    if (overrideDir === '' || typeof overrideDir !== 'string' || !path.isAbsolute(overrideDir)) {
      throw new Error(`MULTIMANAGER_DATA_DIR must be an absolute path, received: "${overrideDir}"`);
    }
    return path.resolve(overrideDir);
  }

  return getFallbackDataDir();
}

module.exports = { getDataDir, getFallbackDataDir, DATA_DIR_ENV, APP_NAME };