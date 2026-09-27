'use strict';

function createAutomationV1Queries(db) {
  const getRun = db.prepare('SELECT * FROM automation_runs_v1 WHERE id = ?');
  const getTasks = db.prepare('SELECT * FROM automation_run_tasks_v1 WHERE run_id = ? ORDER BY rowid');
  const getTask = db.prepare('SELECT * FROM automation_run_tasks_v1 WHERE id = ?');
  const insertRun = db.prepare(`INSERT INTO automation_runs_v1
    (id,project_id,profile_id,manifest_snapshot,status,created_at,updated_at)
    VALUES (@id,@projectId,@profileId,@manifestSnapshot,'queued',@now,@now)`);
  const insertTask = db.prepare(`INSERT INTO automation_run_tasks_v1
    (id,run_id,profile_id,status,updated_at) VALUES (@id,@runId,@profileId,'queued',@now)`);
  const create = db.transaction((run, tasks) => { insertRun.run(run); for (const task of tasks) insertTask.run(task); });
  return {
    create(run, tasks) { create(run, tasks); return getRun.get(run.id); },
    getRun(id) { return getRun.get(id) || null; },
    getTasks(runId) { return getTasks.all(runId); },
    getTask(id) { return getTask.get(id) || null; },
    markRun(id, status, errorCode = null) { db.prepare(`UPDATE automation_runs_v1 SET status=?, error_code=?, started_at=CASE WHEN ?='running' THEN ? ELSE started_at END, completed_at=CASE WHEN ? IN ('completed','failed','cancelled','timed_out') THEN ? ELSE completed_at END, updated_at=? WHERE id=?`).run(status, errorCode, status, new Date().toISOString(), status, new Date().toISOString(), new Date().toISOString(), id); return getRun.get(id) || null; },
    markTask(id, status, exitCode = null, errorCode = null) { db.prepare(`UPDATE automation_run_tasks_v1 SET status=?, exit_code=?, error_code=?, child_pgid=CASE WHEN ?='running' THEN child_pgid ELSE NULL END, started_at=CASE WHEN ?='running' THEN ? ELSE started_at END, completed_at=CASE WHEN ? IN ('completed','failed','cancelled','timed_out') THEN ? ELSE completed_at END, updated_at=? WHERE id=?`).run(status, exitCode, errorCode, status, status, new Date().toISOString(), status, new Date().toISOString(), new Date().toISOString(), id); return getTask.get(id) || null; },
    setTaskExecution(id, browserInstanceId, pgid) { db.prepare('UPDATE automation_run_tasks_v1 SET browser_instance_id=?, child_pgid=?, updated_at=? WHERE id=?').run(browserInstanceId, pgid, new Date().toISOString(), id); },
    requestCancel(id) { db.prepare("UPDATE automation_runs_v1 SET cancel_requested=1, updated_at=? WHERE id=? AND status IN ('queued','running')").run(new Date().toISOString(), id); return getRun.get(id) || null; },
    listRecoverable() { return db.prepare("SELECT * FROM automation_runs_v1 WHERE status IN ('queued','running') ORDER BY created_at").all(); },
  };
}

module.exports = { createAutomationV1Queries };
