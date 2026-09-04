const express = require('express');
const { getDatabase } = require('../db');
const { createScheduleQueries, createScheduledRunQueries, createRunQueries, createProjectQueries, createProfileQueries } = require('../db/queries');
const { logger } = require('../logger');
const { broadcast } = require('../core/websocket');
const { v4: uuidv4 } = require('uuid');

function isValidTimeOfDay(str) {
  return /^([01]\d|2[0-3]):([0-5]\d)$/.test(str);
}

function isValidDays(days) {
  if (!Array.isArray(days) || days.length === 0) return false;
  if (days.length > 7) return false;
  const set = new Set(days);
  if (set.size !== days.length) return false;
  for (const d of days) {
    if (!Number.isInteger(d) || d < 0 || d > 6) return false;
  }
  return true;
}

function toScheduledRunContract(run) {
  if (!run) return null;
  return {
    id: run.id,
    schedule_id: run.schedule_id,
    planned_start_at: run.planned_start_at,
    status: run.status,
    actual_run_id: run.actual_run_id,
    attempt_count: run.attempt_count,
    last_error: run.last_error,
    last_error_at: run.last_error_at,
    next_retry_at: run.next_retry_at,
  };
}
function broadcastSchedule(schedule) {
  try { broadcast({ type: 'schedule_update', schedule }); } catch (_e) { /* ignore */ }
}
function broadcastScheduledRun(run) {
  const c = toScheduledRunContract(run);
  if (!c) return;
  try { broadcast({ type: 'scheduled_run_update', scheduled_run: c }); } catch (_e) { /* ignore */ }
}

function validateScheduleCreate(body) {
  const { name, time_of_day, days_of_week, is_active, parallel_limit, pairs, template_run_id } = body;
  if (!name || typeof name !== 'string' || name.trim().length === 0) return 'name is required';
  if (!time_of_day || !isValidTimeOfDay(time_of_day)) return 'time_of_day must be HH:MM 00:00-23:59';
  if (!isValidDays(days_of_week)) return 'days_of_week must be non-empty unique array 0..6';
  if (parallel_limit !== undefined && (!Number.isInteger(parallel_limit) || parallel_limit < 1 || parallel_limit > 20)) return 'parallel_limit must be 1..20';
  const hasPairs = Array.isArray(pairs) && pairs.length > 0;
  const hasTemplate = typeof template_run_id === 'string' && template_run_id.length > 0;
  if ((hasPairs && hasTemplate) || (!hasPairs && !hasTemplate)) return 'exactly one of pairs or template_run_id must be provided';
  if (hasPairs) {
    const pairsErr = getPairsStructureError(pairs);
    if (pairsErr) return pairsErr;
  }
  return null;
}

function getPairsStructureError(pairs) {
  if (!Array.isArray(pairs) || pairs.length === 0) return 'pairs must be non-empty array';
  const seen = new Set();
  for (const p of pairs) {
    if (!p || !p.project_name || !p.profile_id) return 'pairs must contain project_name and profile_id';
    const key = `${p.project_name}::${p.profile_id}`;
    if (seen.has(key)) return 'pairs must be unique';
    seen.add(key);
  }
  return null;
}

function validatePairsRefs(projQ, profQ, pairs) {
  const validated = [];
  for (const p of pairs) {
    const proj = projQ.getByName(p.project_name);
    if (!proj || !proj.is_active) return { error: `project not found or inactive: ${p.project_name}` };
    const prof = profQ.getById(p.profile_id);
    if (!prof) return { error: `profile not found: ${p.profile_id}` };
    validated.push({ project_name: p.project_name, profile_id: p.profile_id });
  }
  return { validated };
}

function createRouter() {
  const router = express.Router();

  // GET /api/schedules/missed must be before /:id
  router.get('/missed', (req, res) => {
    const db = getDatabase();
    const srq = createScheduledRunQueries(db);
    const items = srq.getMissed();
    res.json({ items });
  });

  router.get('/', (req, res) => {
    const db = getDatabase();
    const sq = createScheduleQueries(db);
    const items = sq.getAll();
    res.json({ items });
  });

  router.post('/', (req, res) => {
    const db = getDatabase();
    const err = validateScheduleCreate(req.body);
    if (err) return res.status(400).json({ error: err });

    const { name, time_of_day, days_of_week, is_active = true, parallel_limit, pairs, template_run_id } = req.body;

    const sq = createScheduleQueries(db);
    const srq = createScheduledRunQueries(db);
    const runQ = createRunQueries(db);
    const projQ = createProjectQueries(db);
    const profQ = createProfileQueries(db);

    // Validate pairs existence if provided (same rules as PUT)
    let validatedPairs = null;
    if (pairs) {
      const refs = validatePairsRefs(projQ, profQ, pairs);
      if (refs.error) return res.status(400).json({ error: refs.error });
      validatedPairs = refs.validated;
    } else if (template_run_id) {
      const tmpl = runQ.getById(template_run_id);
      if (!tmpl) return res.status(400).json({ error: 'template_run not found' });
      if (tmpl.status !== 'template') return res.status(400).json({ error: 'template_run_id must be template run' });
    }

    try {
      let schedule;
      if (validatedPairs) {
        const result = sq.createWithTemplate({
          name: name.trim(),
          time_of_day,
          days_of_week,
          is_active: !!is_active,
          parallel_limit: parallel_limit || 2,
        }, validatedPairs);
        schedule = sq.getById(result.schedule.id);
      } else {
        // create from existing template
        const id = uuidv4();
        const raw = sq.create({ id, name: name.trim(), template_run_id, time_of_day, days_of_week, is_active: !!is_active });
        if (parallel_limit !== undefined) {
          runQ.updateParallelLimit(template_run_id, parallel_limit);
        }
        schedule = sq.getById(id);
      }

      // Create future slot
      const { computeNextSlot } = require('../scheduler');
      const next = computeNextSlot(new Date(), schedule.time_of_day, schedule.days_of_week);
      if (next && schedule.is_active) {
        const iso = next.toISOString();
        const created = srq.createFutureSlot(schedule.id, iso);
        if (created) broadcastScheduledRun(created);
      }

      const enriched = sq.getById(schedule.id);
      broadcastSchedule(enriched);
      logger.info({ scheduleId: schedule.id }, 'Schedule created');
      res.status(201).json(enriched);
    } catch (e) {
      logger.error({ err: e.message }, 'Failed to create schedule');
      if (e.message.includes('UNIQUE')) return res.status(409).json({ error: 'Schedule conflict' });
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.put('/:id', (req, res) => {
    const db = getDatabase();
    const sq = createScheduleQueries(db);
    const srq = createScheduledRunQueries(db);
    const existing = sq.getByIdRaw(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Schedule not found' });

    // Replacement mode: body contains pairs — replace template-run tasks only.
    // Does not change name/time/days/active/limit and does not touch future slots.
    if (req.body.pairs !== undefined) {
      const structErr = getPairsStructureError(req.body.pairs);
      if (structErr) return res.status(400).json({ error: structErr });
      const projQ = createProjectQueries(db);
      const profQ = createProfileQueries(db);
      const refs = validatePairsRefs(projQ, profQ, req.body.pairs);
      if (refs.error) return res.status(400).json({ error: refs.error });
      if (srq.hasProcessing(req.params.id)) {
        return res.status(409).json({ error: 'Schedule has processing run', code: 'PROCESSING' });
      }
      try {
        const updated = sq.replaceTemplateTasks(req.params.id, refs.validated);
        broadcastSchedule(updated);
        logger.info({ scheduleId: req.params.id }, 'Schedule tasks replaced');
        return res.json(updated);
      } catch (e) {
        logger.error({ err: e.message }, 'Failed to replace schedule tasks');
        return res.status(500).json({ error: 'Internal server error' });
      }
    }

    const { name, time_of_day, days_of_week, is_active, parallel_limit } = req.body;
    if (time_of_day !== undefined && !isValidTimeOfDay(time_of_day)) return res.status(400).json({ error: 'time_of_day must be HH:MM' });
    if (days_of_week !== undefined && !isValidDays(days_of_week)) return res.status(400).json({ error: 'days_of_week invalid' });
    if (parallel_limit !== undefined && (!Number.isInteger(parallel_limit) || parallel_limit < 1 || parallel_limit > 20)) return res.status(400).json({ error: 'parallel_limit must be 1..20' });
    if (name !== undefined && (typeof name !== 'string' || name.trim().length === 0)) return res.status(400).json({ error: 'name invalid' });

    const needsReschedule = (time_of_day !== undefined && time_of_day !== existing.time_of_day) || (days_of_week !== undefined && JSON.stringify(days_of_week) !== existing.days_of_week);
    const newActive = is_active !== undefined ? !!is_active : !!existing.is_active;

    try {
      const tx = db.transaction(() => {
        sq.update(req.params.id, { name, time_of_day, days_of_week, is_active, parallel_limit });
        if (needsReschedule && newActive) {
          srq.deleteFutureSlots(req.params.id);
        } else if (!newActive) {
          srq.deleteFutureSlots(req.params.id);
        }
      });
      tx();

      // Recreate future slot if active
      if (newActive) {
        const schedule = sq.getById(req.params.id);
        const { computeNextSlot } = require('../scheduler');
        const futureExists = srq.hasFutureSlot(req.params.id);
        if (!futureExists) {
          const next = computeNextSlot(new Date(), schedule.time_of_day, schedule.days_of_week);
          if (next) {
            const iso = next.toISOString();
            const created = srq.createFutureSlot(schedule.id, iso);
            if (created) broadcastScheduledRun(created);
          }
        }
      }

      const updated = sq.getById(req.params.id);
      broadcastSchedule(updated);
      // Broadcast removal of future slot if deactivated
      if (!newActive) {
        // we already deleted, but need to inform GUI to remove? broadcast schedule update is enough
      }
      res.json(updated);
    } catch (e) {
      logger.error({ err: e.message }, 'Failed to update schedule');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.delete('/:id', (req, res) => {
    const db = getDatabase();
    const sq = createScheduleQueries(db);
    const srq = createScheduledRunQueries(db);
    const existing = sq.getByIdRaw(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Schedule not found' });
    if (srq.hasProcessing(req.params.id)) return res.status(409).json({ error: 'Schedule has processing run', code: 'PROCESSING' });

    try {
      const deleted = sq.delete(req.params.id);
      broadcast({ type: 'schedule_update', schedule: { id: req.params.id, _deleted: true } });
      logger.info({ scheduleId: req.params.id }, 'Schedule deleted');
      res.json({ status: 'deleted' });
    } catch (e) {
      logger.error({ err: e.message }, 'Failed to delete schedule');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.post('/:schedule_id/runs/:scheduled_run_id/execute', (req, res) => {
    const db = getDatabase();
    const srq = createScheduledRunQueries(db);
    const sq = createScheduleQueries(db);
    const { schedule_id, scheduled_run_id } = req.params;
    const scheduled = srq.getById(scheduled_run_id);
    if (!scheduled || scheduled.schedule_id !== schedule_id) return res.status(404).json({ error: 'Scheduled run not found' });
    if (scheduled.status !== 'missed') return res.status(409).json({ error: 'Only missed runs can be executed', code: 'INVALID_STATUS', scheduled_run: scheduled });

    const schedule = sq.getByIdRaw(schedule_id);
    if (!schedule) return res.status(404).json({ error: 'Schedule not found' });

    // Claim missed -> processing (without retry count change)
    const claimed = srq.executeMissedToProcessing(scheduled_run_id);
    if (!claimed) return res.status(409).json({ error: 'Cannot execute', code: 'INVALID_STATUS', scheduled_run: srq.getById(scheduled_run_id) });
    broadcastScheduledRun(claimed);

    try {
      const result = srq.createRunFromTemplateAtomically(scheduled_run_id, schedule.template_run_id);
      broadcastScheduledRun(result.scheduledRun);
      // launch after commit
      const { launchRun } = require('../executor/launcher');
      launchRun(result.runId, { db }).catch(err => logger.error({ err: err.message }, 'Failed to launch missed run'));
      // ensure next slot
      const { computeNextSlot } = require('../scheduler');
      if (!srq.hasFutureSlot(schedule_id) && schedule.is_active) {
        const enriched = sq.getById(schedule_id);
        const next = computeNextSlot(new Date(), enriched.time_of_day, enriched.days_of_week);
        if (next) {
          const iso = next.toISOString();
          const created = srq.createFutureSlot(schedule_id, iso);
          if (created) broadcastScheduledRun(created);
        }
      }
      res.json({ scheduled_run: result.scheduledRun, run_id: result.runId });
    } catch (err) {
      const msg = err.message || String(err);
      const updated = srq.revertToMissed(scheduled_run_id, msg);
      broadcastScheduledRun(updated);
      if (msg.includes('template has no valid tasks') || msg.includes('not found')) {
        return res.status(409).json({ error: msg, code: 'INVALID_TEMPLATE', scheduled_run: updated });
      }
      return res.status(500).json({ error: msg, scheduled_run: updated });
    }
  });

  router.post('/:schedule_id/runs/:scheduled_run_id/dismiss', (req, res) => {
    const db = getDatabase();
    const srq = createScheduledRunQueries(db);
    const { schedule_id, scheduled_run_id } = req.params;
    const scheduled = srq.getById(scheduled_run_id);
    if (!scheduled || scheduled.schedule_id !== schedule_id) return res.status(404).json({ error: 'Scheduled run not found' });
    if (scheduled.status !== 'missed') return res.status(409).json({ error: 'Only missed runs can be dismissed', code: 'INVALID_STATUS', scheduled_run: scheduled });
    const dismissed = srq.dismiss(scheduled_run_id);
    if (!dismissed) return res.status(409).json({ error: 'Cannot dismiss', scheduled_run: srq.getById(scheduled_run_id) });
    broadcastScheduledRun(dismissed);
    res.json({ scheduled_run: dismissed });
  });

  return router;
}

module.exports = { createSchedulesRouter: createRouter, getPairsStructureError, validatePairsRefs, validateScheduleCreate, isValidTimeOfDay, isValidDays };
