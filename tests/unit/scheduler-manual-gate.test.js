import { describe, it, expect } from 'vitest';

/**
 * WMM-20261007-01: manual-run gate matrix (POST /api/v1/runs requires a
 * grant, counted LIVE — terminal runs hold nothing).
 */

const { evaluateManualGate } = require('../../src/control-plane/scheduler-arbiter.js');

function gate(overrides = {}) {
  return evaluateManualGate({
    ownActive: 0,
    globalActive: 0,
    manualLimit: 1,
    maxConcurrent: 2,
    loadOpen: true,
    ...overrides,
  });
}

describe('manual gate matrix (WMM-20261007-01 §4.1, live model)', () => {
  it('admits the first manual run', () => {
    expect(gate()).toEqual({ ok: true });
  });

  it('second parallel manual -> 409 MANUAL_QUOTA_EXCEEDED with used/limit', () => {
    let code = null;
    let details = null;
    try {
      gate({ ownActive: 1, manualLimit: 1 });
    } catch (err) {
      code = err.code;
      details = err.details;
    }
    expect(code).toBe('MANUAL_QUOTA_EXCEEDED');
    expect(details).toEqual({ used: 1, limit: 1 });
  });

  it('full house -> 429 DISPATCH_BUSY with used/limit', () => {
    let code = null;
    let details = null;
    try {
      gate({ ownActive: 0, globalActive: 2, maxConcurrent: 2 });
    } catch (err) {
      code = err.code;
      details = err.details;
    }
    expect(code).toBe('DISPATCH_BUSY');
    expect(details).toEqual({ used: 2, limit: 2 });
  });

  it('overload -> 503 DISPATCH_PAUSED_OVERLOAD (current runs untouched)', () => {
    let code = null;
    try {
      gate({ loadOpen: false });
    } catch (err) {
      code = err.code;
    }
    expect(code).toBe('DISPATCH_PAUSED_OVERLOAD');
  });

  it('custom manualLimit > 1 allows that many live manuals', () => {
    expect(gate({ ownActive: 1, manualLimit: 2 })).toEqual({ ok: true });
    let code = null;
    try {
      gate({ ownActive: 2, manualLimit: 2 });
    } catch (err) {
      code = err.code;
    }
    expect(code).toBe('MANUAL_QUOTA_EXCEEDED');
  });

  it('terminal runs hold nothing: sequential manuals always pass the per-user gate', () => {
    // A completed run leaves ownActive at 0, so the next POST is admitted.
    expect(gate({ ownActive: 0, manualLimit: 1 })).toEqual({ ok: true });
  });
});
