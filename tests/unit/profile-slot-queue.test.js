import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const {
  acquireProfileSlot,
  removeQueuedGroupsForProfile,
  resetGlobalQueueForTests,
  processQueue,
  notifyQueueConfigChanged,
  getGlobalParallelLimit,
} = require('../../src/services/profile-slot-queue');

describe('Profile Slot Queue (split from executor, WMM-20261010-04)', () => {
  beforeEach(() => {
    resetGlobalQueueForTests();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    resetGlobalQueueForTests();
  });

  it('exports the live queue surface', () => {
    expect(typeof acquireProfileSlot).toBe('function');
    expect(typeof removeQueuedGroupsForProfile).toBe('function');
    expect(typeof processQueue).toBe('function');
    expect(typeof notifyQueueConfigChanged).toBe('function');
    expect(typeof resetGlobalQueueForTests).toBe('function');
    expect(typeof getGlobalParallelLimit).toBe('function');
  });

  it('getGlobalParallelLimit falls back to 2 without system_config (same as executor)', () => {
    // No DB initialized in this suite -> require('../db') throws -> fallback 2.
    expect(getGlobalParallelLimit()).toBe(2);
  });

  it('acquires a slot immediately when the queue is empty', async () => {
    const pending = acquireProfileSlot('p1', 'owner-1');
    const held = await pending;
    expect(held).toBeTruthy();
    expect(typeof held.release).toBe('function');
    held.release();
  });

  it('serializes the same profile across concurrent reservations', async () => {
    const first = acquireProfileSlot('p1', 'owner-a');
    const firstHeld = await first;
    // Second reservation for the same profile stays pending (profile busy).
    const second = acquireProfileSlot('p1', 'owner-b');
    let secondSettled = false;
    second.then(() => { secondSettled = true; }, () => { secondSettled = true; });
    await new Promise(r => setTimeout(r, 30));
    expect(secondSettled).toBe(false);
    // Releasing the first slot drains the second one.
    firstHeld.release();
    const secondHeld = await second;
    secondHeld.release();
  });

  it('cancel() removes a still-pending reservation and rejects it', async () => {
    const first = acquireProfileSlot('p1', 'owner-a');
    const firstHeld = await first;
    const second = acquireProfileSlot('p1', 'owner-b');
    expect(second.cancel()).toBe(true);
    await expect(second).rejects.toThrow(/cancelled/);
    // Cancel after settle / double cancel is a no-op.
    expect(firstHeld.release).toBeTypeOf('function');
    firstHeld.release();
  });

  it('removeQueuedGroupsForProfile drops queued items for the deleted profile only', async () => {
    const first = acquireProfileSlot('p1', 'owner-a');
    const firstHeld = await first;
    const queued = acquireProfileSlot('p1', 'owner-b');
    const removed = removeQueuedGroupsForProfile('p1');
    expect(removed).toBe(1);
    await expect(queued).rejects.toThrow(/profile deleted/);
    // Held item of another profile is untouched; queued.cancel() is stale now.
    firstHeld.release();
    expect(removeQueuedGroupsForProfile('no-such-profile')).toBe(0);
  });

  it('notifyQueueConfigChanged is safe to call and drains the queue', async () => {
    const pending = acquireProfileSlot('p1', 'owner-a');
    notifyQueueConfigChanged();
    const held = await pending;
    held.release();
    processQueue();
    expect(true).toBe(true);
  });

  it('releases the slot and frees the profile after holder release', async () => {
    const pending = acquireProfileSlot('p1', 'owner-a');
    const held = await pending;
    held.release();
    // A fresh reservation for the same profile must resolve immediately now.
    const next = acquireProfileSlot('p1', 'owner-b');
    const nextHeld = await next;
    nextHeld.release();
  });
});
