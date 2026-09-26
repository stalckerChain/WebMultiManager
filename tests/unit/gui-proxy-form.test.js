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
  it('blankEditForm prefills the owner pair for viewing and editing', () => {
    const form = blankEditForm({ id: 3, type: 'http', host: 'h.example', port: 8080, username: 'owner-u', password: 'owner-p', has_auth: true, is_active: true });
    expect(form.username).toBe('owner-u');
    expect(form.password).toBe('owner-p');
    expect(form.hasAuth).toBe(true);
    expect(form.host).toBe('h.example');
    const fresh = blankEditForm(null);
    expect(fresh).toMatchObject({ id: null, username: '', password: '', hasAuth: false, is_active: true });
    const noAuth = blankEditForm({ id: 4, type: 'http', host: 'h', port: 1, username: null, password: null, has_auth: false, is_active: true });
    expect(noAuth.username).toBe('');
    expect(noAuth.password).toBe('');
  });

  it('credentialPatch replaces, clears explicitly, allows absent only on create', () => {
    expect(credentialPatch({ username: 'u', password: 'p', clearCredentials: false, allowAbsent: true }))
      .toEqual({ username: 'u', password: 'p' });
    expect(credentialPatch({ username: '', password: '', clearCredentials: false, allowAbsent: true })).toEqual({});
    expect(credentialPatch({ username: '', password: '', clearCredentials: true, allowAbsent: false }))
      .toEqual({ username: null, password: null });
    // Edit mode: erased or one-sided fields reject without the clear action.
    expect(() => credentialPatch({ username: 'u', password: '', clearCredentials: false, allowAbsent: false }))
      .toThrowError(expect.objectContaining({ code: 'AUTH_PAIR_REQUIRED' }));
    expect(() => credentialPatch({ username: '', password: '', clearCredentials: false, allowAbsent: false }))
      .toThrowError(expect.objectContaining({ code: 'AUTH_PAIR_REQUIRED' }));
  });

  it('build payloads carry the visible pair; edit keeps it unless cleared', () => {
    expect(buildCreatePayload({ type: 'http', host: 'h', port: 1, username: 'u', password: 'p', is_active: true }))
      .toMatchObject({ username: 'u', password: 'p' });
    expect(buildCreatePayload({ type: 'http', host: 'h', port: 1, username: '', password: '', is_active: false }))
      .not.toHaveProperty('username');
    // Prefilled edit submit preserves the pair.
    expect(buildUpdatePayload({ type: 'http', host: 'h', port: 1, username: 'owner-u', password: 'owner-p', is_active: true }, { clearCredentials: false }))
      .toMatchObject({ username: 'owner-u', password: 'owner-p' });
    expect(buildUpdatePayload({ type: 'http', host: 'h', port: 1, username: 'n-u', password: 'n-p', is_active: true }, { clearCredentials: false }))
      .toMatchObject({ username: 'n-u', password: 'n-p' });
    expect(buildUpdatePayload({ type: 'http', host: 'h', port: 1, username: 'owner-u', password: 'owner-p', is_active: true }, { clearCredentials: true }))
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
