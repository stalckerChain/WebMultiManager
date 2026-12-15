'use strict';

/**
 * System status serializers (WMM-20261216-01, TS §23.3 Metrics MVP).
 *
 * Pure functions, no I/O. Two jobs:
 *  1. serializeRuntimeSystemStats(raw) — validate/re-shape the upstream
 *     runtime snapshot (FR1) into the exact allowlist DTO. Malformed input
 *     (wrong types, arrays, garbage) → null; the route then answers with
 *     runtime:null + RUNTIME_UNAVAILABLE rather than relaying junk.
 *  2. serializeSystemStatus(...) — assemble the CP envelope (FR2) from
 *     already-validated local numbers + the runtime DTO, computing
 *     `degraded`.
 *
 * Security: only numbers, booleans, nulls and state enums pass through.
 * No strings from upstream are ever copied except the two ISO timestamps
 * (collected_at/last_tick_at, validated as parseable dates) and the
 * server-owned version. No paths, env, error messages (TS §21.1/§23.2).
 */

const INSTANCE_STATES = new Set(['starting', 'running', 'stopping', 'stopped', 'failed', 'orphaned']);
const LEASE_STATES = new Set(['acquiring', 'active', 'releasing', 'failed']);
const LEASE_OWNERS = new Set(['manual', 'automation']);
const TASK_STATES = new Set([
  'queued', 'waiting_lease', 'starting_browser', 'running',
  'completed', 'cancelling', 'cancelled', 'failed', 'timed_out',
]);
const RUN_STATES = new Set([
  'queued', 'running', 'completed', 'partial', 'cancelling',
  'failed', 'cancelled', 'timed_out',
]);
const RUNTIME_PUBLIC_STATES = new Set(['absent', 'starting', 'running', 'stopping', 'failed']);

function isCount(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && Number.isSafeInteger(value);
}

function msOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
}

function isoOrNull(value) {
  if (typeof value !== 'string' || value.length > 40) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? value : null;
}

function countMapOrNull(raw, states) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const state of states) {
    out[state] = isCount(raw[state]) ? raw[state] : 0;
  }
  return out;
}

function durationOrNull(raw, prefix) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return {
    [`${prefix}_avg_ms`]: msOrNull(raw[`${prefix}_avg_ms`]),
    [`${prefix}_max_ms`]: msOrNull(raw[`${prefix}_max_ms`]),
    [`${prefix}_samples`]: isCount(raw[`${prefix}_samples`]) ? raw[`${prefix}_samples`] : 0,
  };
}

/**
 * Validate the upstream runtime snapshot against the FR1 contract.
 * @param {unknown} raw - parsed upstream body
 * @returns {object|null} exact allowlist DTO or null when malformed
 */
function serializeRuntimeSystemStats(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const browserInstances = countMapOrNull(raw.browser_instances, INSTANCE_STATES);
  if (!browserInstances) return null;

  let leases = null;
  if (raw.leases && typeof raw.leases === 'object' && !Array.isArray(raw.leases)) {
    leases = {};
    for (const owner of LEASE_OWNERS) {
      const ownerRaw = raw.leases[owner];
      const ownerMap = countMapOrNull(ownerRaw, LEASE_STATES);
      if (!ownerMap) return null;
      leases[owner] = ownerMap;
    }
  } else {
    return null;
  }

  const tasks = countMapOrNull(raw.tasks, TASK_STATES);
  if (!tasks) return null;
  const runs = countMapOrNull(raw.runs, RUN_STATES);
  if (!runs) return null;

  let scheduler = null;
  if (raw.scheduler && typeof raw.scheduler === 'object' && !Array.isArray(raw.scheduler)) {
    scheduler = {
      last_tick_at: isoOrNull(raw.scheduler.last_tick_at),
      tick_age_ms: msOrNull(raw.scheduler.tick_age_ms),
      pending_occurrence_lag_ms: msOrNull(raw.scheduler.pending_occurrence_lag_ms),
      active_schedules: isCount(raw.scheduler.active_schedules) ? raw.scheduler.active_schedules : 0,
    };
  } else {
    return null;
  }

  const startDur = durationOrNull(raw.durations, 'browser_start');
  const taskDur = durationOrNull(raw.durations, 'task');
  if (!startDur || !taskDur) return null;
  const durations = { ...startDur, ...taskDur };

  let processBlock = null;
  if (raw.process && typeof raw.process === 'object' && !Array.isArray(raw.process)) {
    processBlock = {
      load_avg_1m: typeof raw.process.load_avg_1m === 'number' && Number.isFinite(raw.process.load_avg_1m) && raw.process.load_avg_1m >= 0
        ? Number(raw.process.load_avg_1m.toFixed(2))
        : null,
      free_mem_bytes: msOrNull(raw.process.free_mem_bytes),
      total_mem_bytes: msOrNull(raw.process.total_mem_bytes),
      rss_bytes: msOrNull(raw.process.rss_bytes),
      cpu_user_ms: msOrNull(raw.process.cpu_user_ms),
      cpu_system_ms: msOrNull(raw.process.cpu_system_ms),
    };
  } else {
    return null;
  }

  let disk = null;
  if (raw.disk && typeof raw.disk === 'object' && !Array.isArray(raw.disk)) {
    disk = {
      data_total_bytes: msOrNull(raw.disk.data_total_bytes),
      data_free_bytes: msOrNull(raw.disk.data_free_bytes),
      logs_total_bytes: msOrNull(raw.disk.logs_total_bytes),
      logs_free_bytes: msOrNull(raw.disk.logs_free_bytes),
    };
  } else {
    return null;
  }

  let streams = null;
  if (raw.streams && typeof raw.streams === 'object' && !Array.isArray(raw.streams)) {
    streams = { bridge_active: isCount(raw.streams.bridge_active) ? raw.streams.bridge_active : 0 };
  } else {
    return null;
  }

  return {
    collected_at: isoOrNull(raw.collected_at) || new Date(0).toISOString(),
    browser_instances: browserInstances,
    leases,
    tasks,
    runs,
    scheduler,
    durations,
    process: processBlock,
    disk,
    streams,
  };
}

/**
 * Assemble the FR2 CP envelope.
 * @param {{version: string|null, collectedAt: string, controlPlane: object,
 *          runtime: object|null, runtimeStatus: string, runtimeError: string|null}} input
 */
function serializeSystemStatus({ version, collectedAt, controlPlane, runtime, runtimeStatus, runtimeError }) {
  const cp = controlPlane && typeof controlPlane === 'object' ? controlPlane : {};
  const runtimes = countMapOrNull(cp.runtimes, ['absent', 'starting', 'running', 'stopping', 'failed'])
    || { absent: 0, starting: 0, running: 0, stopping: 0, failed: 0 };
  const dispatch = (cp.dispatch && typeof cp.dispatch === 'object') ? cp.dispatch : {};
  const streams = (cp.streams && typeof cp.streams === 'object') ? cp.streams : {};
  const processBlock = (cp.process && typeof cp.process === 'object') ? cp.process : null;
  const disk = (cp.disk && typeof cp.disk === 'object') ? cp.disk : null;

  const status = RUNTIME_PUBLIC_STATES.has(runtimeStatus) ? runtimeStatus : 'failed';
  const runtimeDto = runtime && typeof runtime === 'object' ? runtime : null;
  const slotsMax = isCount(dispatch.slots_max) ? dispatch.slots_max : 0;

  const degraded = runtimeDto === null || runtimes.failed > 0 || slotsMax === 0;

  return {
    collected_at: isoOrNull(collectedAt) || new Date(0).toISOString(),
    version: typeof version === 'string' && version.length <= 32 ? version : null,
    degraded,
    control_plane: {
      runtimes,
      runtime_crash_count: isCount(cp.runtime_crash_count) ? cp.runtime_crash_count : 0,
      dispatch: {
        slots_used: isCount(dispatch.slots_used) ? dispatch.slots_used : 0,
        slots_max: slotsMax,
        paused: dispatch.paused === true,
        heartbeat_age_ms: msOrNull(dispatch.heartbeat_age_ms),
      },
      streams: { active: isCount(streams.active) ? streams.active : 0 },
      process: processBlock
        ? {
            load_avg_1m: typeof processBlock.load_avg_1m === 'number' && Number.isFinite(processBlock.load_avg_1m)
              ? Number(processBlock.load_avg_1m.toFixed(2))
              : null,
            free_mem_bytes: msOrNull(processBlock.free_mem_bytes),
            total_mem_bytes: msOrNull(processBlock.total_mem_bytes),
            rss_bytes: msOrNull(processBlock.rss_bytes),
            cpu_user_ms: msOrNull(processBlock.cpu_user_ms),
            cpu_system_ms: msOrNull(processBlock.cpu_system_ms),
          }
        : null,
      disk: disk
        ? {
            cp_total_bytes: msOrNull(disk.cp_total_bytes),
            cp_free_bytes: msOrNull(disk.cp_free_bytes),
          }
        : null,
    },
    runtime: runtimeDto,
    runtime_status: status,
    runtime_error: runtimeDto === null ? (typeof runtimeError === 'string' ? runtimeError : 'RUNTIME_UNAVAILABLE') : null,
  };
}

module.exports = { serializeRuntimeSystemStats, serializeSystemStatus };
