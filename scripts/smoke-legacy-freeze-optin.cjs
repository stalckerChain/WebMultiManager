// WMM-20261010-01 slice 1: opt-in rollback smoke (node-scenario, no Docker).
// WEBMM_LEGACY_AUTOMATION_ENABLED=1 must re-mount the real legacy routers —
// legacy prefixes are NOT 410 (they hit the real router, which 500s on an
// uninitialized DB, proving the stub is gone).
process.env.WEBMM_LEGACY_AUTOMATION_ENABLED = '1';
process.env.WEBMM_DATA_DIR = process.env.WEBMM_DATA_DIR || require('path').join(require('os').tmpdir(), 'wmm-freeze-smoke-optin');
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

  const legacy = ['/api/projects', '/api/matrix', '/api/runs', '/api/schedules', '/api/internal/runs/x'];
  for (const path of legacy) {
    const res = await request(app).get(path).set(AUTH);
    check(`GET ${path} (rollback, not 410)`, res.status === 410 ? '410' : 'not-410', 'not-410');
  }
  const settings = await request(app).get('/api/settings/automation').set(AUTH);
  check('GET /api/settings/automation (rollback, not 410)', settings.status === 410 ? '410' : 'not-410', 'not-410');

  const failed = results.filter((r) => !r.ok);
  console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length === 0 ? 0 : 1);
})();
