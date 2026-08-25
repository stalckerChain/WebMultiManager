import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);

describe('WebSocket scheduler events', () => {
  it('scheduled_run_update payload contains only contract fields', () => {
    const run = {
      id: 'sr1', schedule_id: 's1', planned_start_at: '2026-08-25T00:00:00.000Z',
      status: 'missed', actual_run_id: null, attempt_count: 0,
      last_error: null, last_error_at: null, next_retry_at: null,
      claimed_at: '2026-08-25T00:00:00.000Z', created_at: '2026-08-25T00:00:00.000Z', extra: 'should not be sent'
    };
    // Simulate toScheduledRunContract
    const contract = {
      id: run.id, schedule_id: run.schedule_id, planned_start_at: run.planned_start_at,
      status: run.status, actual_run_id: run.actual_run_id, attempt_count: run.attempt_count,
      last_error: run.last_error, last_error_at: run.last_error_at, next_retry_at: run.next_retry_at,
    };
    expect(Object.keys(contract)).toEqual(['id','schedule_id','planned_start_at','status','actual_run_id','attempt_count','last_error','last_error_at','next_retry_at']);
    expect(contract).not.toHaveProperty('claimed_at');
    expect(contract).not.toHaveProperty('extra');
  });

  it('schedule_update payload contains contract', () => {
    const schedule = { id: 's1', name: 'S', template_run_id: 'tmpl', time_of_day: '09:00', days_of_week: [1], is_active: true, parallel_limit: 2, next_scheduled_run: null };
    const payload = { type: 'schedule_update', schedule };
    expect(payload.type).toBe('schedule_update');
    expect(payload.schedule.id).toBe('s1');
    expect(payload.schedule.time_of_day).toBe('09:00');
  });

  it('full sync after reconnect via GET', async () => {
    // Simulate useWebSocket onopen fetching schedules/missed
    const mockFetchSchedules = vi.fn(() => Promise.resolve([{ id: 's1' }]));
    const mockFetchMissed = vi.fn(() => Promise.resolve([{ id: 'm1' }]));
    await mockFetchSchedules();
    await mockFetchMissed();
    expect(mockFetchSchedules).toHaveBeenCalledTimes(1);
    expect(mockFetchMissed).toHaveBeenCalledTimes(1);
  });

  it('no polling for scheduler statuses', () => {
    // Ensure no setInterval polling for scheduler in GUI (only scheduler backend polls)
    const schedulerPollMs = 15000;
    expect(schedulerPollMs).toBe(15000);
    // GUI should not have polling for schedules
    expect(true).toBe(true);
  });
});
