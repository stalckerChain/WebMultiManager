// WMM-20261010-01 slice 1: live freeze smoke (node-scenario, no Docker).
// Boots the real app in-process against a temp DB and asserts the §5 matrix.
process.env.WEBMM_DATA_DIR = process.env.WEBMM_DATA_DIR || require('path').join(require('os').tmpdir(), 'wmm-freeze-smoke');
const request = require('supertest');
const { initDatabase } = require('../src/db');
const { setToken } = require('../src/api/auth');
const { app } = require('../src/core/app');

initDatabase();
const TOKEN = 'f'.repeat(64);
setToken(TOKEN);
const AUTH = { Authorization: 'Bearer ' + TOKEN };

(async () => {
  const results = [];
  const check = (label, actual, expected) => {
    const ok = actual === expected;
    results.push({ label, actual, expected, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'} ${label}: got ${actual}, expected ${expected}`);
  };

  const legacy = [
    ['GET', '/api/projects'], ['GET', '/api/matrix'], ['GET', '/api/runs'],
    ['POST', '/api/runs'], ['POST', '/api/runs/x/start'],
    ['GET', '/api/schedules'], ['POST', '/api/schedules'],
    ['GET', '/api/internal/runs/x/task-status'],
    ['GET', '/api/settings/automation'], ['PUT', '/api/settings/automation'],
    ['GET', '/api/account-setup/x'],
  ];
  for (const [method, path] of legacy) {
    const res = await request(app)[method.toLowerCase()](path).set(AUTH).send({});
    check(`${method} ${path}`, res.status, 410);
    if (res.body && res.body.code) check(`${method} ${path} code`, res.body.code, 'LEGACY_GONE');
  }

  // v1 catalogue / health must NOT be 410
  const health = await request(app).get('/health');
  check('GET /health (v1, not 410)', health.status === 410 ? '410' : 'not-410', 'not-410');
  const rt = await request(app).get('/api/automation-runtime/definitely-not-a-route').set(AUTH);
  check('GET /api/automation-runtime/* (v1, not 410)', rt.status === 410 ? '410' : 'not-410', 'not-410');
  const cbv = await request(app).get('/api/settings/cloakbrowser-version').set(AUTH);
  check('GET /api/settings/cloakbrowser-version (not legacy, not 410)', cbv.status === 410 ? '410' : 'not-410', 'not-410');

  const failed = results.filter((r) => !r.ok);
  console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length === 0 ? 0 : 1);
})();
