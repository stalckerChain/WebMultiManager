'use strict';

const crypto = require('crypto');
const {
  BrowserInstanceState,
  InstanceNotFoundError,
} = require('./browser-runtime');

/**
 * In-memory registry for browser instances.
 * Manages active instances indexed by browserInstanceId.
 * Thread-safe within single-process Node.js event loop.
 */
class BrowserInstanceRegistry {
  constructor() {
    /** @type {Map<string, Object>} browserInstanceId -> instance record */
    this.instances = new Map();
  }

  /**
   * Register a new instance record.
   * @param {string} profileId
   * @param {Object} [options]
   * @param {string} [options.ownerType]
   * @param {string} [options.ownerId]
   * @returns {string} browserInstanceId
   */
  createInstance(profileId, options = {}) {
    // A durable caller (lifecycle service) may supply the pre-acquired
    // browserInstanceId so the DB row and the in-memory record share one
    // opaque identity. Otherwise generate server-side.
    let browserInstanceId = options.browserInstanceId || null;
    if (typeof browserInstanceId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(browserInstanceId)) {
      browserInstanceId = crypto.randomUUID();
    }
    const now = new Date().toISOString();
    const record = {
      browserInstanceId,
      profileId,
      ownerType: options.ownerType || null,
      ownerId: options.ownerId || null,
      state: BrowserInstanceState.STARTING,
      createdAt: now,
      startedAt: null,
      stoppedAt: null,
      failure: null,
      // Internal fields - not part of public API
      processIdentity: null,
      cdpEndpoint: null,
      streamTarget: null,
    };
    this.instances.set(browserInstanceId, record);
    return browserInstanceId;
  }

  /**
   * Get instance record by browserInstanceId.
   * @param {string} browserInstanceId
   * @returns {Object}
   * @throws {InstanceNotFoundError}
   */
  getInstance(browserInstanceId) {
    const record = this.instances.get(browserInstanceId);
    if (!record) {
      throw new InstanceNotFoundError(browserInstanceId);
    }
    return record;
  }

  /**
   * Update instance state.
   * @param {string} browserInstanceId
   * @param {string} state
   * @param {Object} [fields]
   */
  updateState(browserInstanceId, state, fields = {}) {
    const record = this.getInstance(browserInstanceId);
    record.state = state;
    Object.assign(record, fields);
    return record;
  }

  /**
   * Set internal process/CDP/stream data on instance.
   * @param {string} browserInstanceId
   * @param {Object} internalData
   */
  setInternalData(browserInstanceId, internalData) {
    const record = this.getInstance(browserInstanceId);
    if (internalData.processIdentity !== undefined) {
      record.processIdentity = internalData.processIdentity;
    }
    if (internalData.cdpEndpoint !== undefined) {
      record.cdpEndpoint = internalData.cdpEndpoint;
    }
    if (internalData.streamTarget !== undefined) {
      record.streamTarget = internalData.streamTarget;
    }
    return record;
  }

  /**
   * Mark instance as running.
   * @param {string} browserInstanceId
   */
  markRunning(browserInstanceId) {
    const record = this.getInstance(browserInstanceId);
    record.state = BrowserInstanceState.RUNNING;
    record.startedAt = new Date().toISOString();
    return record;
  }

  /**
   * Mark instance as stopping.
   * @param {string} browserInstanceId
   */
  markStopping(browserInstanceId) {
    const record = this.getInstance(browserInstanceId);
    record.state = BrowserInstanceState.STOPPING;
    return record;
  }

  /**
   * Mark instance as stopped.
   * @param {string} browserInstanceId
   */
  markStopped(browserInstanceId) {
    const record = this.getInstance(browserInstanceId);
    record.state = BrowserInstanceState.STOPPED;
    record.stoppedAt = new Date().toISOString();
    return record;
  }

  /**
   * Mark instance as failed.
   * @param {string} browserInstanceId
   * @param {string} code
   * @param {string} message
   */
  markFailed(browserInstanceId, code, message) {
    const record = this.getInstance(browserInstanceId);
    record.state = BrowserInstanceState.FAILED;
    record.failure = { code, message };
    return record;
  }

  /**
   * Remove instance from registry.
   * @param {string} browserInstanceId
   */
  removeInstance(browserInstanceId) {
    this.instances.delete(browserInstanceId);
  }

  /**
   * Check if instance exists.
   * @param {string} browserInstanceId
   * @returns {boolean}
   */
  hasInstance(browserInstanceId) {
    return this.instances.has(browserInstanceId);
  }

  /**
   * Find active instance for a profile (starting/running/stopping).
   * @param {string} profileId
   * @returns {Object|null}
   */
  findActiveByProfileId(profileId) {
    for (const record of this.instances.values()) {
      if (record.profileId === profileId &&
          record.state !== BrowserInstanceState.STOPPED &&
          record.state !== BrowserInstanceState.FAILED) {
        return record;
      }
    }
    return null;
  }

  /**
   * Get all instances.
   * @returns {Object[]}
   */
  getAllInstances() {
    return Array.from(this.instances.values());
  }

  /**
   * Get all running/stopping instances for shutdown.
   * @returns {Object[]}
   */
  getManagedInstances() {
    return this.getAllInstances().filter(r =>
      r.state === BrowserInstanceState.RUNNING ||
      r.state === BrowserInstanceState.STOPPING ||
      r.state === BrowserInstanceState.STARTING
    );
  }

  /**
   * Get count of managed instances.
   * @returns {number}
   */
  getManagedCount() {
    return this.getManagedInstances().length;
  }

  /**
   * Clear all instances (shutdown).
   */
  clear() {
    this.instances.clear();
  }
}

module.exports = { BrowserInstanceRegistry };
