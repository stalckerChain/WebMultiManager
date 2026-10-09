/**
 * WMM-20261010-01 slice 1: grep regression gate against new legacy callers.
 *
 * Only the frozen legacy surfaces may require executor/launcher:
 *   src/api/runs.js        (POST /:id/start — unmounted under freeze)
 *   src/api/schedules.js   (execute missed — unmounted under freeze)
 *   src/scheduler/index.js (poll processDueRuns — not started under freeze)
 *
 * Any NEW src/ file requiring executor/launcher is a regression: a fresh
 * bypass path around the freeze. The gate fails with the offending file so
 * the developer can either remove the call or extend the stub/unmount.
 */

import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';

const ALLOWLIST = new Set([
  'src/api/runs.js',
  'src/api/schedules.js',
  'src/scheduler/index.js',
  // executor/index.js requires launcher only in tests via module mocks; the
  // launcher itself requires executor/index (RunExecutor) — that is the
  // frozen pair, not a new caller.
  'src/executor/launcher.js',
]);

describe('legacy freeze — launcher require allowlist (WMM-20261010-01)', () => {
  it('no src/ file outside the allowlist requires executor/launcher', () => {
    // ripgrep: files containing "executor/launcher" require path
    const out = execFileSync('grep', [
      '-rlE',
      "require\\((['\"]).*executor/launcher\\1\\)",
      'src/',
    ], { encoding: 'utf-8' });
    const offenders = out
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .filter((f) => !ALLOWLIST.has(f));
    expect(
      offenders,
      `New launcher callers bypass the freeze: ${offenders.join(', ')}. ` +
      'Either remove the call or extend the freeze stub/unmount.',
    ).toEqual([]);
  });

  it('executor/launcher is not required by any bootstrap/server entry point', () => {
    // index.js/bootstrap.js/app.js must not pull the launcher directly.
    let out = '';
    try {
      out = execFileSync('grep', [
        '-rlE',
        "require\\((['\"]).*executor/launcher\\1\\)",
        'src/index.js',
        'src/bootstrap.js',
        'src/core/app.js',
      ], { encoding: 'utf-8' });
    } catch (e) {
      // grep exits 1 on no matches — that is the pass case.
      if (e.status !== 1) throw e;
      out = e.stdout || '';
    }
    expect(out.trim()).toBe('');
  });
});
