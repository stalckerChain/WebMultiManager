import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  blankEditForm,
  credentialPatch,
  buildCreatePayload,
  buildUpdatePayload,
} from '../../gui/src/renderer/utils/proxy-form.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

describe('proxy form helpers (rev3 owner model)', () => {
  it('blankEditForm never renders stored credentials, keeps hasAuth flag', () => {
    const form = blankEditForm({ id: 3, type: 'http', host: 'h.example', port: 8080, username: 'owner-u', password: 'owner-p', has_auth: true, is_active: true });
    expect(form.username).toBe('');
    expect(form.password).toBe('');
    expect(form.hasAuth).toBe(true);
    expect(form.host).toBe('h.example');
    const fresh = blankEditForm(null);
    expect(fresh).toMatchObject({ id: null, hasAuth: false, is_active: true });
  });

  it('credentialPatch keeps, replaces or explicitly clears; rejects one-sided', () => {
    expect(credentialPatch({ username: '', password: '', clearCredentials: false })).toEqual({});
    expect(credentialPatch({ username: 'u', password: 'p', clearCredentials: false })).toEqual({ username: 'u', password: 'p' });
    expect(credentialPatch({ username: '', password: '', clearCredentials: true })).toEqual({ username: null, password: null });
    expect(() => credentialPatch({ username: 'u', password: '', clearCredentials: false })).toThrowError(expect.objectContaining({ code: 'AUTH_PAIR_REQUIRED' }));
  });

  it('build payloads carry the pair only when intended', () => {
    expect(buildCreatePayload({ type: 'http', host: 'h', port: 1, username: 'u', password: 'p', is_active: true }))
      .toMatchObject({ username: 'u', password: 'p' });
    expect(buildCreatePayload({ type: 'http', host: 'h', port: 1, username: '', password: '', is_active: false }))
      .not.toHaveProperty('username');
    expect(buildUpdatePayload({ type: 'http', host: 'h', port: 1, username: '', password: '', is_active: true }, { clearCredentials: false }))
      .not.toHaveProperty('username');
    expect(buildUpdatePayload({ type: 'http', host: 'h', port: 1, username: '', password: '', is_active: true }, { clearCredentials: true }))
      .toMatchObject({ username: null, password: null });
  });

  it('form layer never touches browser storage, query or console', () => {
    for (const rel of ['gui/src/renderer/utils/proxy-form.js', 'gui/src/renderer/views/ProxyModal.vue', 'gui/src/renderer/stores/proxies.js']) {
      // Comments document the boundary; scan code only.
      const raw = readFileSync(resolve(root, rel), 'utf8');
      const src = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      expect(src).not.toMatch(/localStorage/);
      expect(src).not.toMatch(/sessionStorage/);
      expect(src).not.toMatch(/\/api\/proxies[^v]/);
      expect(src).not.toMatch(/console\.(log|info|debug)/);
    }
  });
});
