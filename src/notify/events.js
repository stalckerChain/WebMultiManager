'use strict';

/**
 * In-process event registry for notify modules (WMM-20261014-01).
 *
 * Scope (slice 1): synchronous fan-out, subscriber isolation, no history,
 * no persistence, no WebSocket. The WS layer (core/websocket.js) covers
 * profile-status/log only and is deliberately not reused here.
 *
 * Contract:
 *   on(type, fn) -> returns off() for that subscriber;
 *   emit(type, payload) -> delivers to every subscriber of the type; a
 *     throwing subscriber is isolated (logged, skipped) so it never breaks
 *     other deliveries or the emitter.
 *
 * The registry never sees or stores secrets: payload shapes are defined
 * by the producers (executor/scheduler) and documented in TASK.md.
 */

const { logger } = require('../logger');

const MAX_TYPE_LEN = 128;

function createEventRegistry() {
  /** @type {Map<string, Set<Function>>} */
  const subscribers = new Map();

  function on(type, fn) {
    if (typeof type !== 'string' || type.length === 0 || type.length > MAX_TYPE_LEN) {
      throw new Error('event type must be a non-empty string');
    }
    if (typeof fn !== 'function') {
      throw new Error('subscriber must be a function');
    }
    let set = subscribers.get(type);
    if (!set) {
      set = new Set();
      subscribers.set(type, set);
    }
    set.add(fn);
    let removed = false;
    return function off() {
      if (removed) return;
      removed = true;
      set.delete(fn);
      if (set.size === 0) subscribers.delete(type);
    };
  }

  function emit(type, payload) {
    const set = subscribers.get(type);
    if (!set || set.size === 0) return;
    // Snapshot: a subscriber may (un)subscribe during delivery.
    for (const fn of Array.from(set)) {
      try {
        fn(payload);
      } catch (err) {
        // Best-effort notifications: a broken subscriber must not break the
        // emitter (run finalization, scheduler tick) or other subscribers.
        try {
          logger.error({ err: err && err.message, eventType: type, component: 'notify-events' }, 'Event subscriber threw — skipped');
        } catch { /* logging itself must never break emit */ }
      }
    }
  }

  function listenerCount(type) {
    const set = subscribers.get(type);
    return set ? set.size : 0;
  }

  function clear() {
    subscribers.clear();
  }

  return { on, emit, listenerCount, clear };
}

// WMM-20261014-01: process-wide singleton so emitters that do not receive
// an injected registry (scheduler tick catch) reach the same subscribers
// as the executor-side emitters. Created lazily so tests can require the
// module without side effects.
let singleton = null;
function getEventRegistry() {
  if (!singleton) singleton = createEventRegistry();
  return singleton;
}

module.exports = { createEventRegistry, getEventRegistry };
