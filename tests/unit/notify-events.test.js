import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { createEventRegistry } = require('../../src/notify/events');

// WMM-20261014-01 §7.1: registry unit tests — delivery to N subscribers,
// subscriber-throw isolation, off() semantics, snapshot during delivery.
describe('notify events registry (WMM-20261014-01)', () => {
  let events;
  beforeEach(() => { events = createEventRegistry(); });

  it('delivers a payload to every subscriber of the type', () => {
    const a = vi.fn();
    const b = vi.fn();
    events.on('run.finished', a);
    events.on('run.finished', b);
    events.emit('run.finished', { runId: 'r1' });
    expect(a).toHaveBeenCalledWith({ runId: 'r1' });
    expect(b).toHaveBeenCalledWith({ runId: 'r1' });
  });

  it('does not deliver across types', () => {
    const a = vi.fn();
    const b = vi.fn();
    events.on('run.finished', a);
    events.on('scheduler.tick_failed', b);
    events.emit('run.finished', { runId: 'r1' });
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).not.toHaveBeenCalled();
  });

  it('emit for a type with no subscribers is a no-op (never throws)', () => {
    expect(() => events.emit('unknown.type', { x: 1 })).not.toThrow();
    expect(events.listenerCount('unknown.type')).toBe(0);
  });

  it('isolates a throwing subscriber: other subscribers still get the payload', () => {
    const good = vi.fn();
    const bad = vi.fn(() => { throw new Error('boom'); });
    events.on('run.finished', bad);
    events.on('run.finished', good);
    // logger.error is called by the registry — silence is not required,
    // but emit must not throw.
    expect(() => events.emit('run.finished', { runId: 'r1' })).not.toThrow();
    expect(good).toHaveBeenCalledTimes(1);
  });

  it('emit never throws even when the logger itself is broken', () => {
    vi.resetModules();
    vi.doMock('../../src/logger', () => ({
      logger: { error() { throw new Error('logger down'); } },
    }));
    const { createEventRegistry: brokenRegistry } = require('../../src/notify/events');
    const registry = brokenRegistry();
    registry.on('run.finished', () => { throw new Error('subscriber down'); });
    expect(() => registry.emit('run.finished', { runId: 'r1' })).not.toThrow();
    vi.doUnmock('../../src/logger');
  });

  it('off() returned by on() removes exactly that subscriber', () => {
    const a = vi.fn();
    const b = vi.fn();
    const offA = events.on('run.finished', a);
    events.on('run.finished', b);
    offA();
    events.emit('run.finished', { runId: 'r1' });
    expect(a).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalledTimes(1);
    // Second call is idempotent.
    expect(() => offA()).not.toThrow();
  });

  it('a subscriber unsubscribing another during delivery does not break emit (snapshot)', () => {
    const late = vi.fn();
    let offLate = null;
    const first = vi.fn(() => { if (offLate) offLate(); });
    events.on('run.finished', first);
    offLate = events.on('run.finished', late);
    // `first` unsubscribes `late` mid-delivery; late still receives this
    // event (snapshot) but not the next one.
    events.emit('run.finished', { n: 1 });
    expect(first).toHaveBeenCalledTimes(1);
    expect(late).toHaveBeenCalledTimes(1);
    events.emit('run.finished', { n: 2 });
    expect(late).toHaveBeenCalledTimes(1);
  });

  it('clear() drops all subscribers', () => {
    const a = vi.fn();
    events.on('run.finished', a);
    events.clear();
    events.emit('run.finished', { runId: 'r1' });
    expect(a).not.toHaveBeenCalled();
  });

  it('rejects invalid type/subscriber at subscribe time', () => {
    expect(() => events.on('', () => {})).toThrow();
    expect(() => events.on('x'.repeat(200), () => {})).toThrow();
    expect(() => events.on('run.finished', 'nope')).toThrow();
  });
});
