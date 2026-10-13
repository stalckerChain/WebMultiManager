import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// WMM-20261013-03 (MM P-3): source contract for the profile-save error paths.
// SFCs are not mounted in this repo (see gui-fixed-table-layout.test.js), so
// the wiring is asserted as text contracts on the .vue sources.

const root = resolve(import.meta.dirname ?? '.', '../..');
function read(rel) {
  return readFileSync(resolve(root, rel), 'utf-8');
}

const profilesPath = 'gui/src/renderer/views/Profiles.vue';
const batchPath = 'gui/src/renderer/components/BatchImportModal.vue';

// Extract a function body by name from a <script setup> source. Matches
// "async function NAME(" or "function NAME(" up to the line that closes it
// at the same indentation ("\n}").
function fnBody(src, name) {
  const re = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\([^)]*\\)\\s*\\{`);
  const m = re.exec(src);
  if (!m) return null;
  const start = m.index;
  // walk braces to find the matching close
  let depth = 0;
  let i = src.indexOf('{', m.index);
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  return null;
}

describe('gui profile-save error contract (WMM-20261013-03)', () => {
  const profiles = read(profilesPath);
  const batch = read(batchPath);

  it('Profiles.vue imports showProfileSaveError from utils/profile-errors.js', () => {
    expect(profiles).toMatch(/import\s*\{\s*showProfileSaveError\s*\}\s*from\s*'\.\.\/utils\/profile-errors\.js'/);
  });

  it('handleSave wraps the store call in try and closes the modal inside try only', () => {
    const body = fnBody(profiles, 'handleSave');
    expect(body).toBeTruthy();
    // try opens before the store mutation and modalOpen=false sits inside it
    const tryIdx = body.indexOf('try');
    const storeIdx = body.search(/profilesStore\.(update|create)/);
    const closeIdx = body.indexOf('modalOpen.value = false');
    expect(tryIdx).toBeGreaterThan(-1);
    expect(storeIdx).toBeGreaterThan(tryIdx);
    expect(closeIdx).toBeGreaterThan(storeIdx);
    expect(closeIdx).toBeLessThan(body.indexOf('catch'));
  });

  it('handleSave calls showProfileSaveError in catch and never closes the modal there', () => {
    const body = fnBody(profiles, 'handleSave');
    expect(body).toBeTruthy();
    const catchIdx = body.indexOf('catch');
    expect(catchIdx).toBeGreaterThan(-1);
    const catchPart = body.slice(catchIdx);
    expect(catchPart).toMatch(/showProfileSaveError\(err,\s*t\)/);
    expect(catchPart).not.toContain('modalOpen.value = false');
  });

  it('handleOneClick wraps create in try/catch and shows the error in catch', () => {
    const body = fnBody(profiles, 'handleOneClick');
    expect(body).toBeTruthy();
    expect(body.indexOf('try')).toBeGreaterThan(-1);
    expect(body.search(/profilesStore\.create/)).toBeGreaterThan(body.indexOf('try'));
    const catchPart = body.slice(body.indexOf('catch'));
    expect(catchPart).toMatch(/showProfileSaveError\(err,\s*t\)/);
    // no modal handling in one-click (it never opens a modal)
    expect(body).not.toContain('modalOpen');
  });

  it('BatchImportModal uses formatProfileSaveError inline, not showProfileSaveError', () => {
    expect(batch).toMatch(/import\s*\{\s*formatProfileSaveError\s*\}\s*from\s*'\.\.\/utils\/profile-errors\.js'/);
    const body = fnBody(batch, 'handleOk');
    expect(body).toBeTruthy();
    expect(body).toMatch(/error\.value\s*=\s*formatProfileSaveError\(err,\s*t\)/);
    // no double display: the modal must not call the toast wrapper
    expect(batch).not.toMatch(/showProfileSaveError/);
    // modal stays open on error: emit('update:open', false) only on success
    const successIdx = body.indexOf("emit('imported')");
    const closeEmitIdx = body.indexOf("emit('update:open', false)");
    expect(successIdx).toBeGreaterThan(-1);
    expect(closeEmitIdx).toBeGreaterThan(successIdx);
  });
});
