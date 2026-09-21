import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createControlPlaneRouter } from '../../src/control-plane/routes.js';

/**
 * Login rate limiting lives in its own file: the limiter is a shared
 * module-level store, so hammering it here cannot affect other suites.
 */
describe('login rate limiting', () => {
  it('fails closed with 429 after the burst budget', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/v1', createControlPlaneRouter({
      provisionerCall: async () => ({ runtimeId: 'rt-x', state: 'absent' }),
    }));
    let last;
    for (let i = 0; i < 25; i += 1) {
      last = await request(app).post('/api/v1/auth/login').send({ login: 'nobody', password: 'wrong-password-01' });
    }
    expect(last.status).toBe(429);
  }, 30000);
});
