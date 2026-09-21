import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const svc = require('../../src/provisioner/service.js');

describe('provisioner socket ownership', () => {
  const OLD_GID = process.env.WEBMM_PROVISIONER_SOCKET_GID;

  afterEach(() => {
    if (OLD_GID === undefined) delete process.env.WEBMM_PROVISIONER_SOCKET_GID;
    else process.env.WEBMM_PROVISIONER_SOCKET_GID = OLD_GID;
  });

  it('defaults to the process group, accepts explicit GID, rejects garbage', () => {
    delete process.env.WEBMM_PROVISIONER_SOCKET_GID;
    expect(svc.resolveSocketGroup()).toBe(process.getegid());
    process.env.WEBMM_PROVISIONER_SOCKET_GID = '12000';
    expect(svc.resolveSocketGroup()).toBe(12000);
    process.env.WEBMM_PROVISIONER_SOCKET_GID = 'nope';
    expect(() => svc.resolveSocketGroup()).toThrow();
    process.env.WEBMM_PROVISIONER_SOCKET_GID = '-5';
    expect(() => svc.resolveSocketGroup()).toThrow();
  });

  it('applies 0770 + group and fails closed when chown is impossible', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-sock-'));
    const sock = path.join(dir, 'p.sock');
    const server = net.createServer();
    return new Promise((resolve, reject) => {
      server.listen(sock, () => {
        try {
          process.env.WEBMM_PROVISIONER_SOCKET_GID = String(process.getegid());
          const applied = svc.applySocketOwnership(sock);
          expect(applied.mode).toBe('770');
          expect(applied.gid).toBe(process.getegid());
          const st = fs.statSync(sock);
          // eslint-disable-next-line no-bitwise
          expect(st.mode & 0o777).toBe(0o770);
          // Foreign GID we cannot assume → fail closed, socket untouched mode-wise.
          process.env.WEBMM_PROVISIONER_SOCKET_GID = '61234';
          let failed = false;
          try { svc.applySocketOwnership(sock); } catch { failed = true; }
          // root can chown arbitrarily; non-root must fail here.
          if (process.getuid() !== 0) expect(failed).toBe(true);
          server.close(() => {
            try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
            resolve();
          });
        } catch (err) {
          server.close(() => reject(err));
        }
      });
    });
  });

  it('provisioner start fails closed on an unusable socket GID', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-prov-'));
    const sock = path.join(dir, 'p.sock');
    process.env.WEBMM_PROVISIONER_SOCKET_GID = '61234';
    const prov = svc.createProvisioner({ dockerSocket: '/nonexistent-docker.sock', provisionerSocket: sock, authToken: 'test-token-12345678' });
    if (process.getuid() === 0) {
      // root can chown to any gid: start would proceed to docker checks later;
      // just restore and skip the assertion.
      delete process.env.WEBMM_PROVISIONER_SOCKET_GID;
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      return;
    }
    await expect(prov.start()).rejects.toThrow(/socket ownership/i);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    delete process.env.WEBMM_PROVISIONER_SOCKET_GID;
  });
});
