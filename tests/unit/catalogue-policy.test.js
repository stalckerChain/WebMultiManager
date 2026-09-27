import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const catalogue = require('../../src/control-plane/catalogue-policy.js');

let tmp;
let catalogueRoot;
let policyPath;

function writeManifest(projectId, obj, { raw = null } = {}) {
  const dir = path.join(catalogueRoot, 'projects', projectId);
  fs.mkdirSync(dir, { recursive: true });
  const body = raw !== null ? raw : JSON.stringify(obj);
  fs.writeFileSync(path.join(dir, 'project.json'), body, 'utf8');
}

function validManifest(projectId, overrides = {}) {
  return {
    manifestFormat: 'webmm-automation-project',
    manifestVersion: 1,
    projectId,
    displayName: `Project ${projectId}`,
    version: '1.0.0',
    entrypoint: 'main.py',
    timeoutSeconds: 300,
    ...overrides,
  };
}

function makeProject(projectId, overrides = {}) {
  const dir = path.join(catalogueRoot, 'projects', projectId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'main.py'), '# entry\n', 'utf8');
  writeManifest(projectId, validManifest(projectId, overrides));
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-cat-unit-'));
  catalogueRoot = path.join(tmp, 'automation');
  policyPath = path.join(tmp, 'policy', 'enabled-projects.txt');
  fs.mkdirSync(path.join(catalogueRoot, 'projects'), { recursive: true });
});

afterEach(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('catalogue-policy unit (WMM-20260929-01)', () => {
  it('validates projectId slugs', () => {
    expect(catalogue.isValidProjectId('demo-1')).toBe(true);
    expect(catalogue.isValidProjectId('A')).toBe(false);
    expect(catalogue.isValidProjectId('-x')).toBe(false);
    expect(catalogue.isValidProjectId('a'.repeat(64))).toBe(false);
    expect(catalogue.isValidProjectId('../x')).toBe(false);
  });

  it('accepts a valid manifest and redacts entrypoint from public DTO', () => {
    makeProject('demo-1');
    const rec = catalogue.readManifestFile(catalogueRoot, 'demo-1');
    expect(rec.valid).toBe(true);
    expect(rec.code).toBe('OK');
    const dto = catalogue.serializePublic(rec.manifest);
    expect(dto).toMatchObject({ projectId: 'demo-1', displayName: 'Project demo-1', version: '1.0.0', timeoutSeconds: 300 });
    expect(JSON.stringify(dto)).not.toContain('main.py');
    expect(JSON.stringify(dto)).not.toContain('/tmp');
  });

  it('rejects bad JSON, wrong version/ID, traversal and oversized files', () => {
    makeProject('good-1');
    writeManifest('bad-json', null, { raw: '{oops' });
    fs.mkdirSync(path.join(catalogueRoot, 'projects', 'bad-json'), { recursive: true });
    // writeManifest above already created dir; ensure file exists
    expect(catalogue.readManifestFile(catalogueRoot, 'bad-json').valid).toBe(false);

    makeProject('good-2');
    writeManifest('good-2', validManifest('other-id'));
    expect(catalogue.readManifestFile(catalogueRoot, 'good-2').code).toBe('ID_MISMATCH');

    const dir3 = path.join(catalogueRoot, 'projects', 'good-3');
    fs.mkdirSync(dir3, { recursive: true });
    fs.writeFileSync(path.join(dir3, 'main.py'), 'x', 'utf8');
    writeManifest('good-3', validManifest('good-3', { manifestVersion: 2 }));
    expect(catalogue.readManifestFile(catalogueRoot, 'good-3').code).toBe('BAD_VERSION');

    const dir4 = path.join(catalogueRoot, 'projects', 'good-4');
    fs.mkdirSync(dir4, { recursive: true });
    writeManifest('good-4', validManifest('good-4', { entrypoint: '../../evil.py' }));
    expect(catalogue.readManifestFile(catalogueRoot, 'good-4').valid).toBe(false);

    const dir5 = path.join(catalogueRoot, 'projects', 'good-5');
    fs.mkdirSync(dir5, { recursive: true });
    fs.writeFileSync(path.join(dir5, 'project.json'), 'x'.repeat(catalogue.MAX_MANIFEST_BYTES + 1));
    expect(catalogue.readManifestFile(catalogueRoot, 'good-5').code).toBe('OVERSIZED');
  });

  it('rejects symlink escape for manifest and entrypoint', () => {
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'evil.json'), JSON.stringify(validManifest('link-1')), 'utf8');
    const dir = path.join(catalogueRoot, 'projects', 'link-1');
    fs.mkdirSync(dir, { recursive: true });
    try { fs.symlinkSync(path.join(outside, 'evil.json'), path.join(dir, 'project.json')); } catch { return; }
    const rec = catalogue.readManifestFile(catalogueRoot, 'link-1');
    expect(rec.valid).toBe(false);
    expect(['SYMLINK', 'SYMLINK_ESCAPE']).toContain(rec.code);
  });

  it('fail-closed policy read: missing/malformed means empty', () => {
    makeProject('demo-1');
    const validSet = new Set(['demo-1']);
    const missing = catalogue.readPolicy(path.join(tmp, 'no-such.txt'), validSet);
    expect(missing.enabledIds).toEqual([]);
    fs.mkdirSync(path.dirname(policyPath), { recursive: true });
    fs.writeFileSync(policyPath, 'demo-1\nunknown-9\nnot valid id!\n# comment\n\ndemo-1\n', 'utf8');
    const parsed = catalogue.readPolicy(policyPath, validSet);
    expect(parsed.enabledIds).toEqual(['demo-1']);
    expect(parsed.malformed).toBe(false);
    fs.writeFileSync(policyPath, 'x'.repeat(catalogue.MAX_POLICY_BYTES + 1), 'utf8');
    const malformed = catalogue.readPolicy(policyPath, validSet);
    expect(malformed.enabledIds).toEqual([]);
    expect(malformed.malformed).toBe(true);
  });

  it('atomic replace keeps old allowlist on failure', () => {
    makeProject('demo-1');
    makeProject('demo-2');
    const first = catalogue.writePolicySync({ catalogueRoot, policyPath, projectIds: ['demo-1'] });
    expect(first.enabledIds).toEqual(['demo-1']);
    expect(fs.readFileSync(policyPath, 'utf8')).toBe('demo-1\n');
    expect(() => catalogue.writePolicySync({ catalogueRoot, policyPath, projectIds: ['demo-1', 'nope-missing'] }))
      .toThrowError(expect.objectContaining({ code: expect.stringMatching(/UNKNOWN_PROJECT|INVALID_PROJECT/) }));
    // Old allowlist preserved.
    expect(fs.readFileSync(policyPath, 'utf8')).toBe('demo-1\n');
    // Stale revision conflicts instead of silently overwriting.
    expect(() => catalogue.writePolicySync({ catalogueRoot, policyPath, projectIds: ['demo-2'], expectedRevision: 'deadbeef' }))
      .toThrowError(expect.objectContaining({ code: 'POLICY_CONFLICT' }));
    expect(fs.readFileSync(policyPath, 'utf8')).toBe('demo-1\n');
    const ok = catalogue.writePolicySync({ catalogueRoot, policyPath, projectIds: ['demo-2'], expectedRevision: first.revision });
    expect(ok.enabledIds).toEqual(['demo-2']);
  });
  it('rejects duplicate/invalid PUT bodies', () => {
    expect(() => catalogue.parsePolicyBodyOrThrow({ projectIds: ['a', 'a'] }))
      .toThrowError(expect.objectContaining({ code: 'DUPLICATE_PROJECT_ID' }));
    expect(() => catalogue.parsePolicyBodyOrThrow({ projectIds: ['BAD'] }))
      .toThrowError(expect.objectContaining({ code: 'INVALID_PROJECT_ID' }));
    expect(() => catalogue.parsePolicyBodyOrThrow({ projectIds: [], extra: 1 }))
      .toThrowError(expect.objectContaining({ code: 'INVALID_CATALOGUE_INPUT' }));
  });

  it('rejects relative configured paths before resolve (deployment contract)', () => {
    expect(() => catalogue.getCatalogueRoot({ WEBMM_CATALOGUE_ROOT: 'relative/path' }))
      .toThrowError(expect.objectContaining({ code: 'INVALID_CATALOGUE_INPUT' }));
    expect(() => catalogue.getCatalogueRoot({ WEBMM_AUTOMATION_ROOT: 'relative/path' }))
      .toThrowError(expect.objectContaining({ code: 'INVALID_CATALOGUE_INPUT' }));
    expect(() => catalogue.getPolicyPath({ WEBMM_CP_POLICY_PATH: 'relative/enabled-projects.txt' }))
      .toThrowError(expect.objectContaining({ code: 'INVALID_CATALOGUE_INPUT' }));
    expect(catalogue.getCatalogueRoot({ WEBMM_CATALOGUE_ROOT: catalogueRoot })).toBe(catalogueRoot);
    expect(catalogue.getPolicyPath({ WEBMM_CP_POLICY_PATH: policyPath })).toBe(policyPath);
  });

  it('leaves no stale temp sibling after a failed write', () => {
    makeProject('demo-1');
    catalogue.writePolicySync({ catalogueRoot, policyPath, body: { projectIds: ['demo-1'] } });
    const dir = require('path').dirname(policyPath);
    const before = new Set(require('fs').readdirSync(dir));
    expect(() => catalogue.writePolicySync({ catalogueRoot, policyPath, body: { projectIds: ['ghost-1'] } }))
      .toThrow();
    const after = require('fs').readdirSync(dir);
    expect(after.filter((f) => f.endsWith('.tmp'))).toEqual([]);
    expect(new Set(after)).toEqual(before);
  });

  it('keeps atomic replacement successful when filesystem fsync is unsupported', () => {
    makeProject('demo-1');
    const sync = vi.spyOn(fs, 'fsyncSync').mockImplementation(() => {
      const err = new Error('operation not permitted');
      err.code = 'EPERM';
      throw err;
    });
    try {
      const result = catalogue.writePolicySync({ catalogueRoot, policyPath, body: { projectIds: ['demo-1'] } });
      expect(result.enabledIds).toEqual(['demo-1']);
      expect(fs.readFileSync(policyPath, 'utf8')).toBe('demo-1\n');
    } finally {
      sync.mockRestore();
    }
  });

  it('aborts before rename and preserves the prior allowlist on fatal fsync failure', () => {
    makeProject('demo-1');
    makeProject('demo-2');
    catalogue.writePolicySync({ catalogueRoot, policyPath, body: { projectIds: ['demo-1'] } });
    const sync = vi.spyOn(fs, 'fsyncSync').mockImplementation(() => {
      const err = new Error('I/O error');
      err.code = 'EIO';
      throw err;
    });
    try {
      expect(() => catalogue.writePolicySync({ catalogueRoot, policyPath, body: { projectIds: ['demo-2'] } }))
        .toThrowError(expect.objectContaining({ code: 'EIO' }));
      expect(fs.readFileSync(policyPath, 'utf8')).toBe('demo-1\n');
      expect(fs.readdirSync(path.dirname(policyPath)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    } finally {
      sync.mockRestore();
    }
  });
});
