import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// Pin test (WMM-20261008-01): a single unified user-runtime image default.
// The runtime image bakes src/ in (Dockerfile COPY src), so a stale tag means
// stale runtime code next to a fresh control plane. Every static default must
// carry the same literal; per-run smokes ($NS tags) are unaffected.
const EXPECTED = 'webmm/user-runtime:wmm-20261008-01';
const REPO = path.resolve(__dirname, '..', '..');
const servicePath = require.resolve('../../src/provisioner/service.js');

const OLD_IMAGE = process.env.WEBMM_RUNTIME_IMAGE;

afterEach(() => {
  if (OLD_IMAGE === undefined) delete process.env.WEBMM_RUNTIME_IMAGE;
  else process.env.WEBMM_RUNTIME_IMAGE = OLD_IMAGE;
  delete require.cache[servicePath];
});

function loadService() {
  delete require.cache[servicePath];
  const mod = require('../../src/provisioner/service.js');
  delete require.cache[servicePath];
  return mod;
}

describe('unified RUNTIME_IMAGE default (WMM-20261008-01)', () => {
  it('provisioner defaults to the unified tag without env override', () => {
    delete process.env.WEBMM_RUNTIME_IMAGE;
    expect(loadService().RUNTIME_IMAGE).toBe(EXPECTED);
  });

  it('explicit WEBMM_RUNTIME_IMAGE keeps priority over the default', () => {
    process.env.WEBMM_RUNTIME_IMAGE = 'webmm/user-runtime:custom-override';
    expect(loadService().RUNTIME_IMAGE).toBe('webmm/user-runtime:custom-override');
  });

  it('dev-stand, env example, compose and static smokes carry the same literal', () => {
    const files = [
      'scripts/webmm-dev.sh',
      '.env.example',
      'docker-compose.user-runtime.yml',
      'scripts/cookie-v1-docker-smoke.sh',
      'scripts/control-plane-provisioning-smoke.sh',
      'docs/DEV.md',
      'docs/DEPLOY.md',
    ];
    for (const rel of files) {
      const body = fs.readFileSync(path.join(REPO, rel), 'utf8');
      expect(body.includes('wmm-20261008-01'), `${rel} must reference wmm-20261008-01`).toBe(true);
    }
  });

  it('no stale user-runtime default literal remains outside history docs', () => {
    // NOTE: control-plane tags (webmm/control-plane:wmm-*) are a separate
    // slice and intentionally untouched here, so match only user-runtime refs.
    const stale = [
      'user-runtime:wmm-20260919-03',
      'user-runtime:wmm-20260922-03',
      'user-runtime:wmm-20260926-02r3ui',
      'user-runtime:wmm-20260928-02',
      'IMAGE_TAG:-wmm-20260919-03',
    ];
    const files = [
      'src/provisioner/service.js',
      'scripts/webmm-dev.sh',
      '.env.example',
      'docker-compose.user-runtime.yml',
      'scripts/cookie-v1-docker-smoke.sh',
      'scripts/control-plane-provisioning-smoke.sh',
      'docs/DEV.md',
    ];
    for (const rel of files) {
      const body = fs.readFileSync(path.join(REPO, rel), 'utf8');
      for (const tag of stale) {
        expect(body.includes(tag), `${rel} must not reference stale ${tag}`).toBe(false);
      }
    }
  });
});
