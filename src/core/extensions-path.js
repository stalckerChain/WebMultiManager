const path = require('path');
const { getDataDir } = require('./data-dir');

function getExtensionsDir() {
  return path.join(getDataDir(), 'extensions');
}

module.exports = { getExtensionsDir };
