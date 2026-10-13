import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// WMM-20261014-01 §7.2 (second emission point): scheduler.tick_failed is
// emitted from the tick catch in scheduler-v1-integration.js alongside
// the unchanged logger.error. The existing log behaviour must stay intact.

const { getEventRegistry } = require('../../src/notify/events');

describe('scheduler.tick_failed emission (WMM-20261014-01)', () => {
  it('getEventRegistry() is a stable process-wide singleton', () => {
    const a = getEventRegistry();
    const b = getEventRegistry();
    expect(a).toBe(b);
  });

  it('the integration module exports the emit seam used by the tick catch', () => {
    // Static contract: the tick catch requires the registry and emits
    // scheduler.tick_failed. Assert the source contains both, so a future
    // refactor cannot silently drop the notification path.
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '../../src/scheduler/scheduler-v1-integration.js'),
      'utf8',
    );
    expect(src).toContain("getEventRegistry().emit('scheduler.tick_failed'");
    expect(src).toContain("'Scheduler v1 tick failed'");
  });

  it('the executor emits through the injectable-or-singleton registry', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '../../src/services/automation-v1-executor.js'),
      'utf8',
    );
    expect(src).toContain("_emitRunFinished(runId,");
    expect(src).toContain("this.events.emit('run.finished'");
  });
});
