import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';

/**
 * P1-1 boundary: the user-runtime backend (src/core/app.js) must not mount
 * the control-plane v1 API nor create the control-plane database. That file
 * boots inside every user runtime container.
 */
describe('user runtime backend has no control plane', () => {
  it('does not serve /api/v1 identity endpoints', async () => {
    const { app } = require('../../src/core/app.js');
    // Legacy Bearer auth answers first with its own shape; the control-plane
    // session login must not exist here at all.
    const res = await request(app).post('/api/v1/auth/login').send({ login: 'x', password: 'y' });
    expect(res.body).not.toHaveProperty('csrfToken');
    expect(res.body?.error?.code).not.toBe('INVALID_CREDENTIALS');
    const me = await request(app).get('/api/v1/auth/me');
    expect(me.body?.user).toBeUndefined();
  });

  it('does not create a control-plane database on boot', () => {
    const dataDir = process.env.MULTIMANAGER_DATA_DIR;
    expect(dataDir).toBeTruthy();
    require('../../src/core/app.js');
    expect(fs.existsSync(path.join(dataDir, 'control-plane.db'))).toBe(false);
  });
});

/**
 * P1-2 deployment: compose.yaml must give web users a working path —
 * in-container listen reachable through published host-loopback ingress,
 * and the mandatory provisioner token must be wired (fail closed without).
 */
describe('control-plane compose deployment', () => {
  const text = fs.readFileSync(path.resolve('compose.yaml'), 'utf8');

  it('binds inside the container netns and publishes host-loopback ingress', () => {
    expect(text).toMatch(/WEBMM_CP_HOST:\s*0\.0\.0\.0/);
    expect(text).toMatch(/"127\.0\.0\.1:\$\{WEBMM_CP_HOST_PORT:-3101\}:3101"/);
  });

  it('requires the provisioner token and forwards bootstrap admin env', () => {
    expect(text).toMatch(/\$\{WEBMM_PROVISIONER_TOKEN:\?/);
    expect(text).toMatch(/WEBMM_BOOTSTRAP_ADMIN_LOGIN/);
    expect(text).toMatch(/WEBMM_BOOTSTRAP_ADMIN_PASSWORD/);
  });

  it('grants no Docker socket to the control plane', () => {
    expect(text).not.toMatch(/docker\.sock/);
    expect(text).not.toMatch(/DOCKER_/);
  });

  it('revives on host reboot with unless-stopped (never always)', () => {
    expect(text).toMatch(/restart:\s*unless-stopped/);
    expect(text).not.toMatch(/restart:\s*always/);
  });

  it('user-runtime harness carries the same reboot policy', () => {
    const harness = fs.readFileSync(path.resolve('docker-compose.user-runtime.yml'), 'utf8');
    expect(harness).toMatch(/restart:\s*unless-stopped/);
    expect(harness).not.toMatch(/restart:\s*always/);
  });
});
