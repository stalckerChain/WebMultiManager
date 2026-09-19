/**
 * BrowserRuntime contract and shared types/states for browser lifecycle.
 *
 * This module defines the runtime boundary between the application layer
 * and the actual browser process execution. Implementations provide
 * the concrete behavior for managing browser processes.
 */

'use strict';

/**
 * Browser instance lifecycle states.
 * @readonly
 * @enum {string}
 */
const BrowserInstanceState = Object.freeze({
  STARTING: 'starting',
  RUNNING: 'running',
  STOPPING: 'stopping',
  STOPPED: 'stopped',
  FAILED: 'failed',
});

/**
 * Owner types for browser instances.
 * @readonly
 * @enum {string}
 */
const OwnerType = Object.freeze({
  MANUAL: 'manual',
  AUTOMATION: 'automation',
});

/**
 * Error codes returned by runtime operations.
 * @readonly
 * @enum {string}
 */
const RuntimeErrorCode = Object.freeze({
  PROFILE_NOT_FOUND: 'PROFILE_NOT_FOUND',
  PROFILE_BUSY: 'PROFILE_BUSY',
  PROFILE_DIR_NOT_FOUND: 'PROFILE_DIR_NOT_FOUND',
  BROWSER_NOT_INSTALLED: 'BROWSER_NOT_INSTALLED',
  BROWSER_START_FAILED: 'BROWSER_START_FAILED',
  RUNTIME_SHUTTING_DOWN: 'RUNTIME_SHUTTING_DOWN',
  RUNTIME_UNSUPPORTED_PLATFORM: 'RUNTIME_UNSUPPORTED_PLATFORM',
  RUNTIME_RESOURCE_EXHAUSTED: 'RUNTIME_RESOURCE_EXHAUSTED',
  INSTANCE_NOT_FOUND: 'INSTANCE_NOT_FOUND',
  SPAWN_FAILED: 'SPAWN_FAILED',
  CDP_TIMEOUT: 'CDP_TIMEOUT',
});

/**
 * Base error class for runtime errors.
 */
class RuntimeError extends Error {
  /**
   * @param {string} code - RuntimeErrorCode
   * @param {string} message - Human-readable message
   * @param {Object} [details] - Additional safe details (no secrets/paths)
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'RuntimeError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Error thrown when a profile is not found.
 */
class ProfileNotFoundError extends RuntimeError {
  constructor(profileId) {
    super(RuntimeErrorCode.PROFILE_NOT_FOUND, `Профиль ${profileId} не найден`);
    this.name = 'ProfileNotFoundError';
    this.profileId = profileId;
  }
}

/**
 * Error thrown when a profile is already running.
 */
class ProfileBusyError extends RuntimeError {
  constructor(profileId) {
    super(RuntimeErrorCode.PROFILE_BUSY, `Профиль ${profileId} уже запущен`);
    this.name = 'ProfileBusyError';
    this.profileId = profileId;
  }
}

/**
 * Error thrown when a profile directory is not found.
 */
class ProfileDirNotFoundError extends RuntimeError {
  constructor(profileId) {
    super(RuntimeErrorCode.PROFILE_DIR_NOT_FOUND, `Директория профиля не найдена`);
    this.name = 'ProfileDirNotFoundError';
    this.profileId = profileId;
    this.details = {};
  }
}

/**
 * Error thrown when browser binary is not found.
 */
class BrowserNotInstalledError extends RuntimeError {
  constructor() {
    super(RuntimeErrorCode.BROWSER_NOT_INSTALLED, 'CloakBrowser не установлен');
    this.name = 'BrowserNotInstalledError';
  }
}

/**
 * Error thrown when browser fails to start.
 */
class BrowserStartFailedError extends RuntimeError {
  constructor(message, cause) {
    super(RuntimeErrorCode.BROWSER_START_FAILED, message);
    this.name = 'BrowserStartFailedError';
    this.cause = cause;
  }
}

/**
 * Error thrown when runtime is shutting down.
 */
class RuntimeShuttingDownError extends RuntimeError {
  constructor() {
    super(RuntimeErrorCode.RUNTIME_SHUTTING_DOWN, 'Runtime завершает работу, новые запуски заблокированы');
    this.name = 'RuntimeShuttingDownError';
  }
}

/**
 * Error thrown when the runtime does not support the current OS platform.
 * LocalXvfbRuntime is Linux-only; other platforms fail before spawn.
 */
class RuntimeUnsupportedPlatformError extends RuntimeError {
  constructor(platform) {
    super(
      RuntimeErrorCode.RUNTIME_UNSUPPORTED_PLATFORM,
      `Browser runtime не поддерживается на платформе ${platform}`,
    );
    this.name = 'RuntimeUnsupportedPlatformError';
    this.details = {};
  }
}

/**
 * Error thrown when display/port capacity is exhausted.
 * No child process is spawned and no reservation leaks on this path.
 */
class RuntimeResourceExhaustedError extends RuntimeError {
  constructor(message) {
    super(RuntimeErrorCode.RUNTIME_RESOURCE_EXHAUSTED, message || 'Нет свободных display/ports для запуска браузера');
    this.name = 'RuntimeResourceExhaustedError';
    this.details = {};
  }
}

/**
 * Error thrown when browser instance is not found.
 */
class InstanceNotFoundError extends RuntimeError {
  constructor(browserInstanceId) {
    super(RuntimeErrorCode.INSTANCE_NOT_FOUND, `Browser instance ${browserInstanceId} не найден`);
    this.name = 'InstanceNotFoundError';
    this.browserInstanceId = browserInstanceId;
  }
}

/**
 * Terminal event types emitted by BrowserRuntime to lifecycle.
 * - unexpected_error / unexpected_exit: crash paths (lifecycle must project to stopped).
 * - shutdown: graceful shutdown path (lifecycle must project each managed profile).
 * Normal stop is lifecycle-coordinated and does NOT emit a terminal event;
 * the lifecycle service performs the explicit transition after confirmed runtime stop.
 * @readonly
 * @enum {string}
 */
const TerminalEventType = Object.freeze({
  UNEXPECTED_ERROR: 'unexpected_error',
  UNEXPECTED_EXIT: 'unexpected_exit',
  SHUTDOWN: 'shutdown',
});

/**
 * @typedef {Object} TerminalEvent
 * @property {string} type - One of TerminalEventType values
 * @property {string} browserInstanceId - Opaque UUID of the terminated instance
 * @property {string} profileId - Associated profile
 * @property {string} state - Terminal runtime state ('failed' for crash, 'stopped' for shutdown)
 * @property {string} [reason] - Safe human-readable reason (no PID/CDP/argv/paths/credentials)
 * @property {number|null} [code] - Process exit code (unexpected_exit only)
 * @property {string|null} [signal] - Process signal (unexpected_exit only)
 * Contract: never contains pid, cdpEndpoint, argv, paths, stack, credentials.
 */

/**
 * @typedef {Object} BrowserInstanceRecord
 * @property {string} browserInstanceId - UUID, unique per start
 * @property {string} profileId - Associated profile
 * @property {string} [ownerType] - 'manual' or 'automation'
 * @property {string} state - One of BrowserInstanceState values
 * @property {string} createdAt - ISO timestamp
 * @property {string} [startedAt] - ISO timestamp
 * @property {string} [stoppedAt] - ISO timestamp
 * @property {Object} [failure] - Failure info { code, message }
 * @property {Object} [processIdentity] - Internal process info (not public)
 * @property {string} [cdpEndpoint] - Internal CDP endpoint (not public)
 * @property {string} [streamTarget] - Internal stream target (not public)
 */

/**
 * @typedef {Object} StartResult
 * @property {string} browserInstanceId - UUID
 * @property {string} profileId
 * @property {string} state
 * @property {string} createdAt
 * @property {string} startedAt
 */

/**
 * @typedef {Object} StopResult
 * @property {string} browserInstanceId
 * @property {string} profileId
 * @property {string} state
 * @property {string} stoppedAt
 */

/**
 * @typedef {Object} RuntimeStatus
 * @property {string} browserInstanceId
 * @property {string} profileId
 * @property {string} state
 * @property {string} createdAt
 * @property {string} [startedAt]
 * @property {string} [stoppedAt]
 * @property {Object} [failure]
 */

/**
 * BrowserRuntime interface contract.
 * Implementations MUST provide these methods.
 * @interface
 */
class BrowserRuntime {
  /**
   * Start a browser instance for the given profile.
   * @param {Object} startSpec - Immutable start specification
   * @param {string} startSpec.profileId
   * @param {string} startSpec.browserPath
   * @param {string[]} startSpec.args
   * @param {string} [startSpec.ownerType]
   * @param {string} [startSpec.ownerId]
   * @param {number} [startSpec.cdpReadyTimeoutMs]
   * @param {number} [startSpec.maxRetries]
   * @param {number} [startSpec.retryDelayMs]
   * @param {Object} startSpec.loggers - { profileLogger, logQueries }
   * @returns {Promise<StartResult>}
   * @throws {ProfileNotFoundError}
   * @throws {ProfileBusyError}
   * @throws {BrowserNotInstalledError}
   * @throws {BrowserStartFailedError}
   * @throws {RuntimeShuttingDownError}
   */
  async start(startSpec) {
    throw new Error('BrowserRuntime.start must be implemented');
  }

  /**
   * Stop a browser instance.
   * @param {string} browserInstanceId
   * @param {Object} [stopOptions]
   * @param {boolean} [stopOptions.force=false]
   * @param {number} [stopOptions.timeoutMs]
   * @returns {Promise<StopResult>}
   * @throws {InstanceNotFoundError}
   */
  async stop(browserInstanceId, stopOptions = {}) {
    throw new Error('BrowserRuntime.stop must be implemented');
  }

  /**
   * Get status of a browser instance.
   * @param {string} browserInstanceId
   * @returns {Promise<RuntimeStatus>}
   * @throws {InstanceNotFoundError}
   */
  async getStatus(browserInstanceId) {
    throw new Error('BrowserRuntime.getStatus must be implemented');
  }

  /**
   * Get CDP endpoint for a running instance.
   * @param {string} browserInstanceId
   * @returns {Promise<string>} Internal CDP endpoint URL
   * @throws {InstanceNotFoundError}
   */
  async getCdpEndpoint(browserInstanceId) {
    throw new Error('BrowserRuntime.getCdpEndpoint must be implemented');
  }

  /**
   * Get stream target for a running instance.
   * @param {string} browserInstanceId
   * @returns {Promise<string|null>} Internal stream target URL or null
   * @throws {InstanceNotFoundError}
   */
  async getStreamTarget(browserInstanceId) {
    throw new Error('BrowserRuntime.getStreamTarget must be implemented');
  }

  /**
   * Clean up a stopped/failed instance.
   * @param {string} browserInstanceId
   * @returns {Promise<{ cleaned: boolean }>}
   * @throws {InstanceNotFoundError}
   */
  async cleanup(browserInstanceId) {
    throw new Error('BrowserRuntime.cleanup must be implemented');
  }

  /**
   * Reconcile runtime state with persisted state on startup.
   * Resets stale profile status/PID from legacy projection.
   * @returns {Promise<{ resetCount: number }>}
   */
  async reconcile() {
    throw new Error('BrowserRuntime.reconcile must be implemented');
  }
}

module.exports = {
  BrowserInstanceState,
  OwnerType,
  RuntimeErrorCode,
  TerminalEventType,
  RuntimeError,
  ProfileNotFoundError,
  ProfileBusyError,
  ProfileDirNotFoundError,
  BrowserNotInstalledError,
  BrowserStartFailedError,
  RuntimeShuttingDownError,
  RuntimeUnsupportedPlatformError,
  RuntimeResourceExhaustedError,
  InstanceNotFoundError,
  BrowserRuntime,
};
