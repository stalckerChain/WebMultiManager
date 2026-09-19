'use strict';

const fs = require('fs');
const net = require('net');

/**
 * Default OS-level display collision probe.
 * A display is taken when /tmp/.X11-unix/X<N> exists.
 */
function defaultIsDisplayTaken(display) {
  try {
    fs.accessSync(`/tmp/.X11-unix/X${display}`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Default OS-level port collision probe (loopback TCP connect).
 * Resolves true when something already listens on 127.0.0.1:port.
 */
function defaultIsPortTaken(port, timeoutMs = 200) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('error', () => {
      socket.destroy();
      resolve(false);
    });
    socket.setTimeout(timeoutMs, () => {
      socket.destroy();
      resolve(false);
    });
  });
}

/**
 * Scoped per-instance resource allocator for LocalXvfbRuntime.
 * Tracks in-memory reservations AND probes the OS for real collisions.
 * All reservations are released explicitly on every terminal path.
 */
class LocalXvfbAllocator {
  /**
   * @param {Object} [deps]
   * @param {number} [deps.displayMin]
   * @param {number} [deps.displayMax]
   * @param {number} [deps.portMin]
   * @param {number} [deps.portMax]
   * @param {number} [deps.maxAttempts]
   * @param {Function} [deps.isDisplayTaken] - (display) => boolean
   * @param {Function} [deps.isPortTaken] - (port) => Promise<boolean>|boolean
   */
  constructor(deps = {}) {
    this.displayMin = deps.displayMin;
    this.displayMax = deps.displayMax;
    this.portMin = deps.portMin;
    this.portMax = deps.portMax;
    this.maxAttempts = deps.maxAttempts || 64;
    this.isDisplayTaken = deps.isDisplayTaken || defaultIsDisplayTaken;
    this.isPortTaken = deps.isPortTaken || defaultIsPortTaken;
    /** @type {Set<number>} */
    this.usedDisplays = new Set();
    /** @type {Set<number>} */
    this.usedPorts = new Set();
    /** @type {Map<string, {display: number, ports: number[]}>} instanceId -> reservation */
    this.reservations = new Map();
  }

  static fromConfig(config, deps = {}) {
    return new LocalXvfbAllocator({
      displayMin: config.displayMin,
      displayMax: config.displayMax,
      portMin: config.portMin,
      portMax: config.portMax,
      maxAttempts: config.maxAllocAttempts,
      ...deps,
    });
  }

  /**
   * Allocate one display + three distinct ports for an instance.
   * Retries boundedly on real collisions; never uses fixed Phase-0 ports.
   * @param {string} instanceId
   * @returns {Promise<{display: number, cdpPort: number, vncPort: number, wsPort: number}>}
   * @throws {Error} with code RUNTIME_RESOURCE_EXHAUSTED when range is exhausted
   */
  async allocate(instanceId) {
    if (this.reservations.has(instanceId)) {
      return this.reservations.get(instanceId).resources;
    }
    const display = await this._allocateDisplay();
    if (display === null) {
      const err = new Error('Display range exhausted');
      err.code = 'RUNTIME_RESOURCE_EXHAUSTED';
      throw err;
    }
    this.usedDisplays.add(display);
    const ports = [];
    try {
      for (let i = 0; i < 3; i += 1) {
        const port = await this._allocatePort();
        if (port === null) {
          const err = new Error('Port range exhausted');
          err.code = 'RUNTIME_RESOURCE_EXHAUSTED';
          throw err;
        }
        this.usedPorts.add(port);
        ports.push(port);
      }
    } catch (err) {
      this.usedDisplays.delete(display);
      for (const p of ports) this.usedPorts.delete(p);
      throw err;
    }
    const resources = {
      display,
      cdpPort: ports[0],
      vncPort: ports[1],
      wsPort: ports[2],
    };
    this.reservations.set(instanceId, { display, ports });
    return resources;
  }

  /**
   * Release every reservation for an instance. Idempotent.
   * @param {string} instanceId
   */
  release(instanceId) {
    const entry = this.reservations.get(instanceId);
    if (!entry) return;
    this.usedDisplays.delete(entry.display);
    for (const p of entry.ports) this.usedPorts.delete(p);
    this.reservations.delete(instanceId);
  }

  /**
   * Release all reservations (shutdown).
   */
  clear() {
    this.usedDisplays.clear();
    this.usedPorts.clear();
    this.reservations.clear();
  }

  /**
   * @returns {{displays: number, ports: number, reservations: number}}
   */
  stats() {
    return {
      displays: this.usedDisplays.size,
      ports: this.usedPorts.size,
      reservations: this.reservations.size,
    };
  }

  async _allocateDisplay() {
    const span = this.displayMax - this.displayMin + 1;
    for (let attempt = 0; attempt < this.maxAttempts; attempt += 1) {
      const candidate = this.displayMin + ((attempt * 37) % span);
      if (this.usedDisplays.has(candidate)) continue;
      let taken = false;
      try {
        taken = await this.isDisplayTaken(candidate);
      } catch {
        taken = false;
      }
      if (!taken) return candidate;
    }
    // Deterministic sweep fallback before giving up.
    for (let d = this.displayMin; d <= this.displayMax; d += 1) {
      if (this.usedDisplays.has(d)) continue;
      let taken = false;
      try {
        taken = await this.isDisplayTaken(d);
      } catch {
        taken = false;
      }
      if (!taken) return d;
    }
    return null;
  }

  async _allocatePort() {
    const span = this.portMax - this.portMin + 1;
    for (let attempt = 0; attempt < this.maxAttempts; attempt += 1) {
      const candidate = this.portMin + ((attempt * 37) % span);
      if (this.usedPorts.has(candidate)) continue;
      let taken = false;
      try {
        taken = await this.isPortTaken(candidate);
      } catch {
        taken = false;
      }
      if (!taken) return candidate;
    }
    for (let p = this.portMin; p <= this.portMax; p += 1) {
      if (this.usedPorts.has(p)) continue;
      let taken = false;
      try {
        taken = await this.isPortTaken(p);
      } catch {
        taken = false;
      }
      if (!taken) return p;
    }
    return null;
  }
}

module.exports = {
  LocalXvfbAllocator,
  defaultIsDisplayTaken,
  defaultIsPortTaken,
};
