import { describe, it, expect } from 'vitest';

// WMM-20261216-01: allowlist-сериализаторы system status (TS §23.3, §21.1).
// Чистые функции: мусор/мусорные типы -> null, лишние ключи вырезаются,
// наружу уходят только числа, enum-состояния и валидные ISO-метки.
const {
  serializeRuntimeSystemStats,
  serializeSystemStatus,
} = require('../../src/control-plane/system-serializers.js');

function goodRuntimeSnapshot() {
  return {
    collected_at: '2026-12-16T10:00:00.000Z',
    browser_instances: { starting: 0, running: 1, stopping: 0, stopped: 2, failed: 0, orphaned: 0 },
    leases: {
      manual: { acquiring: 0, active: 1, releasing: 0, failed: 0 },
      automation: { acquiring: 0, active: 0, releasing: 0, failed: 0 },
    },
    tasks: {
      queued: 0, waiting_lease: 0, starting_browser: 0, running: 0,
      completed: 3, cancelling: 0, cancelled: 0, failed: 1, timed_out: 0,
    },
    runs: { queued: 0, running: 0, completed: 2, partial: 0, cancelling: 0, failed: 0, cancelled: 0, timed_out: 0 },
    scheduler: {
      last_tick_at: '2026-12-16T09:59:59.000Z',
      tick_age_ms: 1200,
      pending_occurrence_lag_ms: null,
      active_schedules: 1,
    },
    durations: {
      browser_start_avg_ms: 4200, browser_start_max_ms: 9000, browser_start_samples: 5,
      task_avg_ms: 1000, task_max_ms: 2000, task_samples: 4,
    },
    process: {
      load_avg_1m: 0.5, free_mem_bytes: 100, total_mem_bytes: 200,
      rss_bytes: 50, cpu_user_ms: 10, cpu_system_ms: 5,
    },
    disk: { data_total_bytes: 1000, data_free_bytes: 900, logs_total_bytes: 100, logs_free_bytes: 90 },
    streams: { bridge_active: 2 },
  };
}

describe('serializeRuntimeSystemStats (WMM-20261216-01)', () => {
  it('валидный снимок проходит без изменений', () => {
    const dto = serializeRuntimeSystemStats(goodRuntimeSnapshot());
    expect(dto).not.toBeNull();
    expect(dto.collected_at).toBe('2026-12-16T10:00:00.000Z');
    expect(dto.browser_instances).toEqual(goodRuntimeSnapshot().browser_instances);
    expect(dto.leases.manual.active).toBe(1);
    expect(dto.tasks.completed).toBe(3);
    expect(dto.scheduler.tick_age_ms).toBe(1200);
    expect(dto.durations.browser_start_avg_ms).toBe(4200);
    expect(dto.streams.bridge_active).toBe(2);
  });

  it('мусор и неверные типы -> null (не ретранслируем)', () => {
    expect(serializeRuntimeSystemStats(null)).toBeNull();
    expect(serializeRuntimeSystemStats(undefined)).toBeNull();
    expect(serializeRuntimeSystemStats('junk')).toBeNull();
    expect(serializeRuntimeSystemStats([1, 2])).toBeNull();
    expect(serializeRuntimeSystemStats(42)).toBeNull();

    const brokenTasks = goodRuntimeSnapshot();
    brokenTasks.tasks = 'oops';
    expect(serializeRuntimeSystemStats(brokenTasks)).toBeNull();

    const brokenLeases = goodRuntimeSnapshot();
    brokenLeases.leases = { manual: { acquiring: 0, active: 0, releasing: 0, failed: 0 } }; // нет automation
    expect(serializeRuntimeSystemStats(brokenLeases)).toBeNull();

    const missingInstances = goodRuntimeSnapshot();
    delete missingInstances.browser_instances;
    expect(serializeRuntimeSystemStats(missingInstances)).toBeNull();
  });

  it('строки/путь/env из апстрима не проходят: лишние ключи вырезаются', () => {
    const dirty = goodRuntimeSnapshot();
    dirty.process = { ...dirty.process, path: '/secret/env', env: 'SECRET=1' };
    dirty.disk = { ...dirty.disk, data_path: '/home/user/.config' };
    dirty.scheduler = { ...dirty.scheduler, error_message: 'ENOENT: /var/lib' };
    const dto = serializeRuntimeSystemStats(dirty);
    expect(dto).not.toBeNull();
    expect(Object.keys(dto.process).sort()).toEqual(
      ['cpu_system_ms', 'cpu_user_ms', 'free_mem_bytes', 'load_avg_1m', 'rss_bytes', 'total_mem_bytes'].sort(),
    );
    expect(dto.disk).toEqual({
      data_total_bytes: 1000, data_free_bytes: 900, logs_total_bytes: 100, logs_free_bytes: 90,
    });
    expect(dto.scheduler).toEqual({
      last_tick_at: '2026-12-16T09:59:59.000Z',
      tick_age_ms: 1200,
      pending_occurrence_lag_ms: null,
      active_schedules: 1,
    });
    const flat = JSON.stringify(dto);
    expect(flat).not.toContain('/secret/env');
    expect(flat).not.toContain('SECRET=1');
    expect(flat).not.toContain('ENOENT');
  });

  it('отрицательные/несчётные числа обнуляются или гасятся в null', () => {
    const dirty = goodRuntimeSnapshot();
    dirty.browser_instances.running = -5;
    dirty.browser_instances.starting = 1.5;
    dirty.streams.bridge_active = 'many';
    dirty.durations.task_avg_ms = -1;
    dirty.durations.task_samples = -3;
    const dto = serializeRuntimeSystemStats(dirty);
    expect(dto).not.toBeNull();
    expect(dto.browser_instances.running).toBe(0);
    expect(dto.browser_instances.starting).toBe(0);
    expect(dto.streams.bridge_active).toBe(0);
    expect(dto.durations.task_avg_ms).toBeNull();
    expect(dto.durations.task_samples).toBe(0);
  });

  it('невалидный collected_at заменяется epoch-значением, а не строкой мусора', () => {
    const dirty = goodRuntimeSnapshot();
    dirty.collected_at = 'not-a-date';
    const dto = serializeRuntimeSystemStats(dirty);
    expect(dto.collected_at).toBe('1970-01-01T00:00:00.000Z');
  });
});

describe('serializeSystemStatus (WMM-20261216-01)', () => {
  function cpBase() {
    return {
      runtimes: { absent: 0, starting: 0, running: 1, stopping: 0, failed: 0 },
      runtime_crash_count: 2,
      dispatch: { slots_used: 1, slots_max: 2, paused: false, heartbeat_age_ms: 3000 },
      streams: { active: 1 },
      process: null,
      disk: null,
    };
  }

  it('runtime в порядке -> degraded:false, runtime_error:null', () => {
    const out = serializeSystemStatus({
      version: '1.7.0',
      collectedAt: '2026-12-16T10:00:00.000Z',
      controlPlane: cpBase(),
      runtime: serializeRuntimeSystemStats(goodRuntimeSnapshot()),
      runtimeStatus: 'running',
      runtimeError: null,
    });
    expect(out.degraded).toBe(false);
    expect(out.runtime_error).toBeNull();
    expect(out.runtime_status).toBe('running');
    expect(out.control_plane.runtime_crash_count).toBe(2);
    expect(out.control_plane.dispatch.slots_max).toBe(2);
    expect(out.version).toBe('1.7.0');
  });

  it('runtime упал -> degraded:true + runtime_error (200-контракт AC3)', () => {
    const out = serializeSystemStatus({
      version: '1.7.0',
      collectedAt: '2026-12-16T10:00:00.000Z',
      controlPlane: cpBase(),
      runtime: null,
      runtimeStatus: 'failed',
      runtimeError: 'RUNTIME_UNAVAILABLE',
    });
    expect(out.degraded).toBe(true);
    expect(out.runtime).toBeNull();
    expect(out.runtime_error).toBe('RUNTIME_UNAVAILABLE');
  });

  it('слоты исчерпаны (slots_max = 0) -> degraded:true', () => {
    const cp = cpBase();
    cp.dispatch = { slots_used: 0, slots_max: 0, paused: true, heartbeat_age_ms: null };
    const out = serializeSystemStatus({
      version: null,
      collectedAt: '2026-12-16T10:00:00.000Z',
      controlPlane: cp,
      runtime: serializeRuntimeSystemStats(goodRuntimeSnapshot()),
      runtimeStatus: 'running',
      runtimeError: null,
    });
    expect(out.degraded).toBe(true);
  });

  it('неизвестный runtime_status гасится в failed, controlPlane-мусор в нули', () => {
    const out = serializeSystemStatus({
      version: 12345,
      collectedAt: 'garbage',
      controlPlane: { runtimes: 'nope', dispatch: null, streams: 'x' },
      runtime: 'junk',
      runtimeStatus: 'exploded',
      runtimeError: null,
    });
    expect(out.runtime_status).toBe('failed');
    expect(out.version).toBeNull();
    expect(out.control_plane.runtime_crash_count).toBe(0);
    expect(out.control_plane.dispatch).toEqual({
      slots_used: 0, slots_max: 0, paused: false, heartbeat_age_ms: null,
    });
    expect(out.control_plane.streams).toEqual({ active: 0 });
    // runtime был мусором -> считаем недоступным, но error не выдумываем.
    expect(out.runtime).toBeNull();
    expect(out.runtime_error).toBe('RUNTIME_UNAVAILABLE');
  });
});
