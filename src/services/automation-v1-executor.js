'use strict';

const childProcess = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { getDataDir } = require('../core/data-dir');
const { createAutomationV1Queries, createBrowserLifecycleQueries, getDatabase } = require('../db');
const { createProfileDataQueries } = require('../db/profile-data');
const { logger } = require('../logger');
const { createBrowserLifecycleService } = require('../browser-composition');
const { BROWSER_CDP_READY_TIMEOUT_MS } = require('../services/browser-lifecycle');

const PROJECT_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const HASH_RE = /^[a-f0-9]{64}$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_LOG_BYTES = 1024 * 1024;

// WMM-20260930-04: server-owned caps. Effective parallelism is bounded by
// min(per-run maxParallel hint, globalCap). Values are host-specific policy
// (single host runs full Xvfb+CloakBrowser instances; 2-way parallelism is
// the Phase-0-proven capacity), not a capacity SLO.
const MAX_TASKS_PER_RUN = 10;
const DEFAULT_MAX_PARALLEL = 2;
const GLOBAL_MAX_PARALLEL = Math.max(1, Number(process.env.WEBMM_AUTOMATION_MAX_PARALLEL) || 2);
const LEASE_POLL_MS = 1000;
// Per-task total lease-wait budget derived from manifest timeoutSeconds.
function leaseWaitBudgetMs(timeoutSeconds) {
  return Math.min(10 * 1000, Math.max(1, Math.floor(Number(timeoutSeconds) * 1000)));
}

function safeError(code) { const err = new Error(code); err.code = code; return err; }
function inside(parent, candidate) { const rel = path.relative(parent, candidate); return rel && !rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel); }

function validateManifestSnapshot(snapshot, automationRoot = '/automation') {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) throw safeError('INVALID_MANIFEST');
  const manifest = snapshot.manifest && typeof snapshot.manifest === 'object' ? snapshot.manifest : snapshot;
  const projectId = snapshot.projectId || manifest.projectId;
  const expectedHash = snapshot.manifestSha256 || snapshot.manifest_sha256 || snapshot.sha256;
  const entrypointHash = snapshot.entrypointSha256 || snapshot.entrypoint_sha256;
  if (!PROJECT_ID_RE.test(projectId || '') || !HASH_RE.test(expectedHash || '') || !HASH_RE.test(entrypointHash || '')) throw safeError('INVALID_MANIFEST');
  const root = path.resolve(automationRoot); const projectDir = path.join(root, 'projects', projectId); const manifestPath = path.join(projectDir, 'project.json');
  let raw;
  try { const st = fs.lstatSync(manifestPath); if (!st.isFile() || st.isSymbolicLink() || st.size > 32 * 1024) throw safeError('INVALID_MANIFEST'); raw = fs.readFileSync(manifestPath); } catch (err) { throw err.code === 'INVALID_MANIFEST' ? err : safeError('MANIFEST_UNAVAILABLE'); }
  const actualHash = crypto.createHash('sha256').update(raw).digest('hex');
  if (actualHash !== expectedHash.toLowerCase()) throw safeError('MANIFEST_MISMATCH');
  let current; try { current = JSON.parse(raw.toString('utf8')); } catch { throw safeError('INVALID_MANIFEST'); }
  if (!current || current.projectId !== projectId || current.manifestFormat !== 'webmm-automation-project' || current.manifestVersion !== 1 || typeof current.entrypoint !== 'string' || typeof current.timeoutSeconds !== 'number') throw safeError('INVALID_MANIFEST');
  for (const key of ['projectId', 'version', 'entrypoint', 'timeoutSeconds']) if (manifest[key] !== undefined && manifest[key] !== current[key]) throw safeError('MANIFEST_MISMATCH');
  if (path.isAbsolute(current.entrypoint) || current.entrypoint.includes('\\') || current.entrypoint.split('/').some((part) => !part || part === '.' || part === '..')) throw safeError('INVALID_MANIFEST');
  const entrypoint = path.resolve(projectDir, current.entrypoint); if (!inside(projectDir, entrypoint)) throw safeError('INVALID_MANIFEST');
  const entryStat = fs.lstatSync(entrypoint); if (!entryStat.isFile() || entryStat.isSymbolicLink()) throw safeError('INVALID_MANIFEST');
  const actualEntrypointHash = crypto.createHash('sha256').update(fs.readFileSync(entrypoint)).digest('hex');
  if (actualEntrypointHash !== entrypointHash.toLowerCase()) throw safeError('ENTRYPOINT_MISMATCH');
  return { projectId, manifest: current, entrypoint };
}

class AutomationV1Executor {
  constructor(deps = {}) {
    this.db = deps.db || getDatabase();
    this.queries = deps.queries || createAutomationV1Queries(this.db);
    this.lifecycleQueries = deps.lifecycleQueries || createBrowserLifecycleQueries(this.db);
    this.spawn = deps.spawn || childProcess.spawn;
    this.automationRoot = deps.automationRoot || process.env.WEBMM_AUTOMATION_ROOT || '/automation';
    this.python = deps.python || process.env.WEBMM_AUTOMATION_PYTHON;
    this.dataDir = deps.dataDir || getDataDir();
    this.browser = deps.browserLifecycle || createBrowserLifecycleService(deps);
    // running: Map<runId, { slots: number, active: Set<taskId>, children: Map<taskId, {child, cancel}> }>
    this.running = new Map();
    // WMM-20261014-01: notify event registry (slice 1 — run.finished emits).
    // Injectable for tests; default is the process-wide singleton so the
    // scheduler tick catch reaches the same subscribers.
    this.events = deps.events || require('../notify/events').getEventRegistry();
  }

  _python() {
    if (!this.python || !path.isAbsolute(this.python)) throw safeError('EXECUTOR_UNAVAILABLE');
    let st = null;
    try { st = fs.statSync(this.python); } catch { throw safeError('EXECUTOR_UNAVAILABLE'); }
    if (!st.isFile() || (st.mode & 0o111) === 0) throw safeError('EXECUTOR_UNAVAILABLE');
    return this.python;
  }

  _runDir(runId) { return path.join(this.dataDir, 'automation-v1', 'runs', runId); }

  _clampMaxParallel(hint) {
    if (hint === undefined || hint === null) return DEFAULT_MAX_PARALLEL;
    const n = Number(hint);
    if (!Number.isInteger(n) || n < 1) return DEFAULT_MAX_PARALLEL;
    return Math.min(n, MAX_TASKS_PER_RUN);
  }

  _effectiveParallel(maxParallel) {
    return Math.min(maxParallel, GLOBAL_MAX_PARALLEL);
  }

  _now() { return new Date().toISOString(); }

  // --- Submit path (WMM-20260930-04: multi-profile) ---
  submit(request) {
    const multi = Array.isArray(request && request.profileIds);
    if (!multi) {
      return this._submitSingle({ snapshot: request.snapshot, profileId: request.profileId });
    }
    return this._submitMulti({ snapshot: request.snapshot, profileIds: request.profileIds, maxParallel: request.maxParallel });
  }

  // WMM-20261009-04: public submit seam for the v1 scheduler tick. Thin
  // delegate to _submitMulti (no refactor of the executor internals) so the
  // tick and the runtime gateway op share one internal entry.
  submitRun({ snapshot, profileIds, maxParallel }) {
    return this.submit({ snapshot, profileIds, maxParallel });
  }

  // WMM-20261015-01: retry of a terminal run's failed/timed_out tasks.
  // Retry = a NEW run (never a mutation of the source): same snapshot object,
  // only the failed profiles, maxParallel inherited from the source. The
  // executor NEVER retries by itself — this is the only explicit entry
  // (the runtime route), there are no auto-retries or retry policies
  // (§2 out of scope, hard-coded ban in code). Each call creates a new
  // run (non-idempotent, like create). Source run is immutable.
  retryFailed(runId) {
    if (typeof runId !== 'string' || !UUID_RE.test(runId)) throw safeError('INVALID_REQUEST');
    const source = this.queries.getRun(runId);
    if (!source) throw safeError('RUN_NOT_FOUND');
    const TERMINAL = ['completed', 'partial', 'failed', 'timed_out'];
    if (!TERMINAL.includes(source.status)) throw safeError('RUN_NOT_RETRYABLE');
    // cancelled is terminal but a deliberate user action — retrying it would
    // resurrect what the user explicitly stopped.
    if (source.status === 'cancelled') throw safeError('RUN_NOT_RETRYABLE');
    const tasks = this.queries.getTasks(runId);
    const failedProfileIds = [...new Set(tasks.filter((t) => ['failed', 'timed_out'].includes(t.status)).map((t) => t.profile_id))];
    if (failedProfileIds.length === 0) throw safeError('NO_RETRYABLE_TASKS');
    // Profiles must exist (retry of a deleted profile makes no sense — the
    // run cannot succeed). Fail closed with the missing UUIDs in details.
    const existsProfile = this.db.prepare('SELECT 1 FROM profiles WHERE id = ? LIMIT 1');
    const missing = [];
    for (const pid of failedProfileIds) {
      if (!existsProfile.get(pid)) missing.push(pid);
    }
    if (missing.length > 0) {
      const err = safeError('RETRY_PROFILE_MISSING');
      err.details = { profiles: missing };
      throw err;
    }
    const snapshot = JSON.parse(source.manifest_snapshot);
    const newRun = this.submit({
      snapshot,
      profileIds: failedProfileIds,
      maxParallel: source.max_parallel,
    });
    this.queries.setRetriedFrom(newRun.id, runId);
    return this.queries.getRun(newRun.id);
  }

  _submitSingle(request) {
    if (!request || typeof request !== 'object' || Array.isArray(request) || Object.keys(request).some((key) => !['snapshot', 'profileId'].includes(key))) throw safeError('INVALID_REQUEST');
    const { snapshot, profileId } = request;
    const checked = validateManifestSnapshot(snapshot, this.automationRoot);
    if (typeof profileId !== 'string' || !UUID_RE.test(profileId)) throw safeError('INVALID_REQUEST');
    this._python();
    const id = crypto.randomUUID();
    const now = this._now();
    const taskId = crypto.randomUUID();
    const instanceId = crypto.randomUUID();
    const ownerId = `automation:${id}:${taskId}`;
    try {
      this.lifecycleQueries.acquire(profileId, { ownerType: 'automation', ownerId, browserInstanceId: instanceId });
    } catch (err) {
      if (err.code === 'PROFILE_BUSY') throw err;
      throw safeError('EXECUTOR_UNAVAILABLE');
    }
    try {
      fs.mkdirSync(this._runDir(id), { recursive: true, mode: 0o700 });
      fs.chmodSync(this._runDir(id), 0o700);
      fs.writeFileSync(path.join(this._runDir(id), 'run.log'), '', { encoding: 'utf8', mode: 0o600 });
      this.queries.create(
        { id, projectId: checked.projectId, profileId, maxParallel: DEFAULT_MAX_PARALLEL, manifestSnapshot: JSON.stringify(snapshot), now },
        [{ id: taskId, runId: id, profileId, now }],
      );
      this.queries.setTaskExecution(taskId, instanceId, null);
    } catch (err) {
      try {
        this.lifecycleQueries.settleTerminal(instanceId, { state: 'failed', failureCode: 'EXECUTION_SETUP_FAILED' });
        this.lifecycleQueries.discardTerminalInstance?.(instanceId);
      } catch { /* release the reservation best-effort */ }
      throw err;
    }
    void this.execute(id, checked);
    return this.queries.getRun(id);
  }

  _submitMulti(request) {
    const { snapshot, profileIds, maxParallel: hint } = request;
    // Strict shape enforced by control plane; this is defense-in-depth.
    if (!Array.isArray(profileIds) || profileIds.length < 1 || profileIds.length > MAX_TASKS_PER_RUN) throw safeError('INVALID_RUN_INPUT');
    const seen = new Set();
    for (const pid of profileIds) {
      if (typeof pid !== 'string' || !UUID_RE.test(pid) || seen.has(pid)) throw safeError('INVALID_RUN_INPUT');
      seen.add(pid);
    }
    const checked = validateManifestSnapshot(snapshot, this.automationRoot);
    this._python();
    const id = crypto.randomUUID();
    const now = this._now();
    const maxParallel = this._clampMaxParallel(hint);
    const effective = this._effectiveParallel(maxParallel);
    const tasks = profileIds.map((profileId) => ({
      id: crypto.randomUUID(),
      runId: id,
      profileId,
      now,
    }));
    // The run dir + aggregate run.log must exist before any task can spawn:
    // _spawnTask appends (never creates) and GET /log reads it. Parity with
    // the single path, which creates both synchronously at submit.
    try {
      fs.mkdirSync(this._runDir(id), { recursive: true, mode: 0o700 });
      fs.chmodSync(this._runDir(id), 0o700);
      fs.writeFileSync(path.join(this._runDir(id), 'run.log'), '', { encoding: 'utf8', mode: 0o600 });
    } catch {
      throw safeError('EXECUTOR_UNAVAILABLE');
    }
    try {
      this.queries.createMulti(
        { id, projectId: checked.projectId, profileId: profileIds[0], maxParallel: effective, manifestSnapshot: JSON.stringify(snapshot), now },
        tasks,
      );
    } catch (err) {
      // UNIQUE(run_id, profile_id) guards against duplicate-task races.
      if (err.code === 'SQLITE_CONSTRAINT_UNIQUE') throw safeError('INVALID_RUN_INPUT');
      throw err;
    }
    void this.executeMulti(id, checked, effective);
    return this.queries.getRun(id);
  }

  // --- Executor: single-task legacy path (kept for backward compat) ---
  async execute(runId, checked = null) {
    const run = this.queries.getRun(runId);
    if (!run || this.running.has(runId)) return;
    try {
      checked = checked || validateManifestSnapshot(JSON.parse(run.manifest_snapshot), this.automationRoot);
      this._python();
    } catch (err) {
      const task = this.queries.getTasks(runId)[0];
      if (task) {
        try { this.lifecycleQueries.settleTerminal(task.browser_instance_id, { state: 'failed', failureCode: err.code || 'EXECUTOR_UNAVAILABLE' }); } catch { /* release is best effort */ }
        this.queries.markTask(task.id, 'failed', null, err.code || 'EXECUTOR_UNAVAILABLE');
      }
      this.queries.markRun(runId, 'failed', err.code || 'EXECUTOR_UNAVAILABLE');
      // WMM-20261014-01: terminal branch — emit like every other finalize
      // path (§5 п.1: every run finish notifies).
      this._emitRunFinished(runId, 'failed');
      return;
    }
    this.queries.markRun(runId, 'running');
    const task = this.queries.getTasks(runId)[0];
    if (this.queries.getRun(runId).cancel_requested) {
      try { this.lifecycleQueries.settleTerminal(task.browser_instance_id, { state: 'stopped' }); } catch { /* release is best effort */ }
      this.queries.markTask(task.id, 'cancelled');
      this.queries.markRun(runId, 'cancelled');
      // WMM-20261014-01: terminal branch — emit (dedup by runId+status).
      this._emitRunFinished(runId, 'cancelled');
      return;
    }
    this.queries.markTask(task.id, 'running');
    const result = await this._runTask(runId, task, checked);
    this.queries.markTask(task.id, result.status, result.code, result.failure);
    this.queries.markRun(runId, result.status, result.failure);
    // WMM-20261014-01: single-task legacy path finalizes directly (no
    // _finalizeRun call) — emit run.finished here for its terminal run.
    // The registry + telegram dedup make a double emit from any other path
    // a no-op, and markTask above is the only terminal transition here.
    this._emitRunFinished(runId, result.status);
  }

  // --- Executor: multi-profile worker pool ---
  async executeMulti(runId, checked, effectiveParallel) {
    const run = this.queries.getRun(runId);
    if (!run || this.running.has(runId)) return;
    const tasks = this.queries.getTasks(runId);
    const slots = Math.min(effectiveParallel, tasks.length);
    this.running.set(runId, { slots, active: new Set(), children: new Map() });
    this.queries.markRun(runId, 'running');
    // Dispatch initial slots.
    for (let i = 0; i < slots; i++) {
      this._dispatchOne(runId, checked);
    }
    // Keep dispatching as slots free, until all tasks are terminal.
    while (this.running.has(runId)) {
      const entry = this.running.get(runId);
      // NOTE: task rows are re-read every iteration — a captured snapshot
      // would never observe terminal transitions and stall finalization.
      const fresh = this.queries.getTasks(runId);
      if (entry.active.size === 0 && fresh.every((t) => ['completed', 'cancelled', 'failed', 'timed_out'].includes(t.status))) {
        // All terminal.
        await this._finalizeRun(runId, checked);
        break;
      }
      const status = this.queries.getRun(runId).status;
      if (['completed', 'partial', 'failed', 'cancelled', 'timed_out'].includes(status)) {
        // Run already finalized by a terminal callback; finalize (idempotent,
        // releases the running entry) and stop the loop.
        await this._finalizeRun(runId, checked);
        break;
      }
      // Wait for a slot to free. NOTE: when active.size < slots the wait
      // below would return instantly (a free slot is not an event), so the
      // loop must still sleep — otherwise it spins at 100% CPU re-reading
      // the same rows (observed live: 30k getRun/getTasks hits in 12s).
      if (entry.active.size > 0) {
        await this._awaitSlotFree(runId, entry, slots);
      }
      // Backstop beat: completion callbacks dispatch directly, so a 1s
      // cadence here only bounds the reconcile/finalize latency.
      await new Promise((r) => setTimeout(r, LEASE_POLL_MS));
      if (!this.running.has(runId)) break;
      this._dispatchOne(runId, checked);
    }
  }

  async _awaitSlotFree(runId, entry, slots) {
    // Poll active children; resolve when at least one completes.
    while (entry.active.size >= slots) {
      const current = this.queries.getRun(runId);
      if (current?.cancel_requested && entry.active.size > 0) {
        // Will be handled by per-task cancel.
      }
      const promise = Promise.race([...entry.active].map((tid) => entry.children.get(tid)?.done || Promise.resolve()));
      try { await Promise.race([promise, new Promise((r) => setTimeout(r, LEASE_POLL_MS))]); } catch { /* keep going */ }
      // If all active completed but none finished, fall through.
    }
  }

  _dispatchOne(runId, checked) {
    const entry = this.running.get(runId);
    if (!entry) return;
    // WMM-20260930-04: lease-wait queue. _tryLeaseWait handles 'queued' tasks:
    // it tries acquire(); on PROFILE_BUSY it sets waiting_lease and starts
    // _pollLease (voided). It must NOT claim waiting_lease tasks here — that
    // would race with _pollLease which owns the waiting_lease→running transition.
    void this._tryLeaseWait(runId, checked);
  }

  // WMM-20260930-04: lease-wait queue. A busy profile → waiting_lease with
  // bounded poll. Never silently retries a terminally failed task.
  // Concurrency safety: the DB claim (queued→waiting_lease) is the atomic
  // take — concurrent dispatchers racing on the same snapshot cannot start
  // the same task twice. The lease is acquired only after winning the claim.
  async _tryLeaseWait(runId, checked) {
    const run = this.queries.getRun(runId);
    if (!run || run.cancel_requested) return;
    const tasks = this.queries.getTasks(runId);
    for (const task of tasks) {
      if (task.status !== 'queued') continue;
      // Atomic take: only one dispatcher wins per task.
      const claimed = this.queries.claimQueuedTask(runId, task.profile_id);
      if (!claimed) continue;
      const instanceId = crypto.randomUUID();
      const ownerId = `automation:${runId}:${claimed.id}`;
      try {
        this.lifecycleQueries.acquire(task.profile_id, { ownerType: 'automation', ownerId, browserInstanceId: instanceId });
        // Lease acquired → promote our claimed task and start it.
        const ready = this.queries.claimWaitingLeaseById(claimed.id);
        if (!ready) {
          // Lost the task after winning the lease (cancelled elsewhere):
          // release our reservation and stop.
          try { this.lifecycleQueries.settleTerminal(instanceId, { state: 'stopped' }); this.lifecycleQueries.discardTerminalInstance?.(instanceId); } catch { /* best-effort */ }
          return;
        }
        this.queries.setTaskExecution(ready.id, instanceId, null);
        void this._startTask(runId, { ...ready, browser_instance_id: instanceId }, checked);
        return;
      } catch (err) {
        if (err.code !== 'PROFILE_BUSY') {
          // Non-retryable: mark failed.
          this.queries.markTask(claimed.id, 'failed', null, err.code || 'EXECUTOR_UNAVAILABLE');
          this._reconcileRun(runId);
          return;
        }
        // PROFILE_BUSY → waiting_lease with bounded poll (claim already set it).
        const timeoutSeconds = checked.manifest.timeoutSeconds || 30;
        void this._pollLease(runId, claimed.id, task.profile_id, instanceId, ownerId, checked, leaseWaitBudgetMs(timeoutSeconds));
        return;
      }
    }
  }

  async _pollLease(runId, taskId, profileId, instanceId, ownerId, checked, budgetMs) {
    const deadline = Date.now() + budgetMs;
    const poll = async () => {
      const run = this.queries.getRun(runId);
      if (!run || run.cancel_requested) {
        // Cancelled while waiting: clean up reservation.
        try { this.lifecycleQueries.settleTerminal(instanceId, { state: 'stopped' }); this.lifecycleQueries.discardTerminalInstance?.(instanceId); } catch { /* best-effort */ }
        this.queries.markTask(taskId, 'cancelled');
        this._reconcileRun(runId);
        return;
      }
      try {
        this.lifecycleQueries.acquire(profileId, { ownerType: 'automation', ownerId, browserInstanceId: instanceId });
        // WMM-20260930-04: claim THIS specific waiting_lease task (not a new
        // 'queued' one). The task was set to waiting_lease by _tryLeaseWait;
        // _pollLease owns the waiting_lease→starting_browser transition.
        const claimed = this.queries.claimWaitingLeaseById(taskId);
        if (claimed) {
          this.queries.setTaskExecution(claimed.id, instanceId, null);
          void this._startTask(runId, claimed, checked);
          return;
        }
        // Lost the race (task cancelled/reclaimed elsewhere): release our
        // reservation and stop polling — this poller no longer owns the task.
        try { this.lifecycleQueries.settleTerminal(instanceId, { state: 'stopped' }); this.lifecycleQueries.discardTerminalInstance?.(instanceId); } catch { /* best-effort */ }
        return;
      } catch (err) {
        if (err.code !== 'PROFILE_BUSY') {
          this.queries.markTask(taskId, 'failed', null, err.code || 'EXECUTOR_UNAVAILABLE');
          this._reconcileRun(runId);
          return;
        }
        if (Date.now() >= deadline) {
          // Bounded wait exhausted: leave in waiting_lease? No — task cannot
          // proceed. Mark failed and reconcile. No hidden retry.
          try { this.lifecycleQueries.settleTerminal(instanceId, { state: 'failed', failureCode: 'LEASE_WAIT_TIMEOUT' }); this.lifecycleQueries.discardTerminalInstance?.(instanceId); } catch { /* best-effort */ }
          this.queries.markTask(taskId, 'timed_out', null, 'LEASE_WAIT_TIMEOUT');
          this._reconcileRun(runId);
          return;
        }
      }
      setTimeout(poll, LEASE_POLL_MS);
    };
    await poll();
  }

  async _startTask(runId, task, checked) {
    const entry = this.running.get(runId);
    if (!entry) {
      // Run stopped while we were acquiring. Release and bail.
      try { this.lifecycleQueries.settleTerminal(task.browser_instance_id, { state: 'stopped' }); } catch { /* best-effort */ }
      return;
    }
    entry.active.add(task.id);
    try { this.queries.setTaskStarted(task.id); } catch { /* terminal race with cancel is handled below */ }
    const done = this._runTask(runId, task, checked).then((result) => {
      this.queries.markTask(task.id, result.status, result.code, result.failure);
      entry.active.delete(task.id);
      entry.children.delete(task.id);
      this._reconcileRun(runId);
      // Free a slot: dispatch next if available.
      if (this.running.has(runId) && this.queries.getRun(runId)?.status === 'running') {
        this._dispatchOne(runId, checked);
      }
    }).catch(() => {
      entry.active.delete(task.id);
      entry.children.delete(task.id);
    });
    entry.children.set(task.id, { done });
  }

  _reconcileRun(runId) {
    const run = this.queries.getRun(runId);
    if (!run) return;
    // Never change a terminal run state (§4.3: late callbacks don't change final).
    if (['completed', 'partial', 'failed', 'cancelled', 'timed_out'].includes(run.status)) return;
    if (run.cancel_requested) {
      // 'cancelling' is transient: flip to 'cancelled' once every task is
      // terminal, otherwise the run (and the executeMulti loop) stalls here.
      const tasks = this.queries.getTasks(runId);
      if (tasks.length && tasks.every((t) => ['completed', 'failed', 'timed_out', 'cancelled'].includes(t.status))) {
        this.queries.markRun(runId, 'cancelled');
      } else if (run.status !== 'cancelling') {
        this.queries.markRun(runId, 'cancelling');
      }
      return;
    }
    const status = this.queries.aggregateRun(runId);
    if (status && ['completed', 'partial', 'failed', 'cancelled', 'timed_out'].includes(status)) {
      this.queries.markRun(runId, status);
    } else if (status === 'running') {
      this.queries.markRun(runId, 'running');
    }
  }

  _finalizeRun(runId, _checked) {
    const run = this.queries.getRun(runId);
    if (!run) { this.running.delete(runId); return; }
    // Never re-aggregate a terminal run: late finalization must not flip
    // 'cancelled' (or any terminal state) back to 'partial'. Just release.
    // WMM-20261014-01: this early exit is also the idempotency gate for the
    // run.finished notification — an already-terminal run emits nothing.
    if (['completed', 'partial', 'failed', 'cancelled', 'timed_out'].includes(run.status)) {
      this._drainChildren(runId, this.running.get(runId));
      this.running.delete(runId);
      return;
    }
    // A requested cancel dominates mixed outcomes: failed-before-cancel +
    // cancelled-by-user must read 'cancelled', not 'partial'. AggregateRun
    // stays pure (no cancel knowledge); the dominance lives here and in
    // _reconcileRun.
    if (run.cancel_requested && !['completed', 'partial', 'failed', 'cancelled', 'timed_out'].includes(run.status)) {
      const tasks = this.queries.getTasks(runId);
      if (tasks.length && tasks.every((t) => ['completed', 'failed', 'timed_out', 'cancelled'].includes(t.status))) {
        this.queries.markRun(runId, 'cancelled');
        this._emitRunFinished(runId, 'cancelled');
        this._drainChildren(runId, this.running.get(runId));
        this.running.delete(runId);
        return;
      }
      // Tasks still draining after cancel: leave the entry, the loop and
      // completion callbacks drive the next step.
      if (run.status !== 'cancelling') this.queries.markRun(runId, 'cancelling');
      return;
    }
    const status = this.queries.aggregateRun(runId);
    if (status && ['completed', 'partial', 'failed', 'cancelled', 'timed_out'].includes(status)) {
      const code = status === 'partial' ? 'PARTIAL_FAILURE' : null;
      this.queries.markRun(runId, status, code);
      this._emitRunFinished(runId, status);
      this._drainChildren(runId, this.running.get(runId));
      this.running.delete(runId);
    }
    // Non-terminal aggregate: leave the running entry — polls/dispatchers
    // still own the remaining tasks.
  }

  /**
   * WMM-20261014-01: emit run.finished for a run that just entered a
   * terminal state. Payload is an allowlisted summary — status, ids and
   * counters only: never tokens, CDP endpoints, cookies, env, proxy
   * credentials or profile paths (grep-gated in tests).
   *
   * `timed_out` tasks are counted under `failed` — they are the failure
   * class from the notification consumer's point of view.
   */
  _emitRunFinished(runId, status) {
    try {
      const run = this.queries.getRun(runId);
      const tasks = this.queries.getTasks(runId);
      const failedTasks = tasks
        .filter((t) => ['failed', 'timed_out'].includes(t.status))
        .map((t) => ({ taskId: t.id, profileId: t.profile_id, errorCode: t.error_code || null }));
      this.events.emit('run.finished', {
        runId,
        projectId: run ? run.project_id : null,
        profileId: run ? run.profile_id : null,
        status,
        totals: {
          total: tasks.length,
          completed: tasks.filter((t) => t.status === 'completed').length,
          failed: failedTasks.length,
          cancelled: tasks.filter((t) => t.status === 'cancelled').length,
        },
        failedTasks,
      });
    } catch (err) {
      // Notifications are best-effort: an emit failure must never change
      // run state or break finalization.
      logger.error({ err: err && err.message, runId, component: 'automation-v1-executor' }, 'run.finished emit failed');
    }
  }

  _drainChildren(runId, entry) {
    if (!entry) return;
    // Children are self-cleaning via _runTask finally block; nothing to kill
    // here beyond what per-task lifecycle already handles.
  }

  // --- Core task execution (reused by both single and multi paths) ---
  async _runTask(runId, task, checked) {
    const ownerId = `automation:${runId}:${task.id}`;
    let started;
    let contextPath = null;
    try {
      started = await this.browser.start({ profileId: task.profile_id, ownerType: 'automation', ownerId, browserInstanceId: task.browser_instance_id, preReserved: true, cdpReadyTimeoutMs: BROWSER_CDP_READY_TIMEOUT_MS });
    } catch {
      return { status: 'failed', code: null, failure: 'BROWSER_START_FAILED' };
    }
    try {
      const cdpEndpoint = await this.browser.runtime.getCdpEndpoint(started.browser_instance_id);
      if (this.queries.getRun(runId).cancel_requested) return { status: 'cancelled', code: null, failure: null };
      const outputDir = path.join(this._runDir(runId), task.id);
      fs.mkdirSync(outputDir, { recursive: true, mode: 0o700 });
      fs.chmodSync(outputDir, 0o700);
      contextPath = path.join(outputDir, 'context.json');
      // WMM-20261013-01: inject opaque profile KV (parsed JSON or null when
      // never written). Fail-closed on read errors: a KV read failure must
      // not be silently downgraded to null (indistinguishable from "not
      // written") — the task does not start (EXECUTION_SETUP_FAILED).
      let profileData = null;
      const kvRow = createProfileDataQueries(this.db).get(task.profile_id);
      if (kvRow) {
        try {
          profileData = JSON.parse(kvRow.value);
        } catch (err) {
          logger.error({ err: err.message, profileId: task.profile_id }, '[AUTOMATION-V1] profile-data row is not valid JSON');
          return { status: 'failed', code: null, failure: 'EXECUTION_SETUP_FAILED' };
        }
      }
      fs.writeFileSync(contextPath, JSON.stringify({ runId, runTaskId: task.id, profileId: task.profile_id, cdpEndpoint, outputDir, profileData }), { mode: 0o600 });
      fs.chmodSync(contextPath, 0o600);
      return await this._spawnTask(runId, task, checked, contextPath, outputDir, cdpEndpoint);
    } catch {
      return { status: 'failed', code: null, failure: 'EXECUTION_SETUP_FAILED' };
    } finally {
      if (contextPath) {
        try { fs.unlinkSync(contextPath); } catch { /* cleanup remains scoped */ }
      }
      try { await this.browser.stop({ profileId: task.profile_id, expectedOwnerType: 'automation', expectedOwnerId: ownerId }); } catch { /* scoped lifecycle cleanup is best effort */ }
    }
  }

  _spawnTask(runId, task, checked, contextPath, outputDir, cdpEndpoint) {
    return new Promise((resolve) => {
      let bytes = 0;
      let settled = false;
      let timedOut = false;
      let cancelled = false;
      let child;
      let timer = null;
      let cancelPoll = null;
      const finish = (result) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          clearInterval(cancelPoll);
          // Legacy single-path: remove from running map on terminal.
          const entry = this.running.get(runId);
          if (entry && !entry.children) {
            this.running.delete(runId);
          }
          resolve(result);
        }
      };
      const terminate = () => {
        if (!child || child.exitCode !== null) return;
        try { process.kill(-child.pid, 'SIGTERM'); } catch { /* process group is already gone */ }
        setTimeout(() => {
          try { process.kill(-child.pid, 'SIGKILL'); } catch { /* process group is already gone */ }
        }, 5000).unref();
      };
      const logPath = path.join(this._runDir(runId), 'run.log');
      const secrets = [cdpEndpoint, contextPath].filter(Boolean);
      let rawLog = Buffer.alloc(0);
      const write = (chunk) => {
        if (rawLog.length >= MAX_LOG_BYTES + 4096) return;
        rawLog = Buffer.concat([rawLog, Buffer.from(chunk)]).subarray(0, MAX_LOG_BYTES + 4096);
      };
      const flush = () => {
        const redacted = secrets.reduce(
          (value, secret) => value.split(secret).join('[REDACTED]'),
          rawLog.toString('utf8'),
        );
        const out = Buffer.from(redacted).subarray(0, MAX_LOG_BYTES);
        bytes = out.length;
        // Never let log I/O break task settlement: a missing/unwritable log
        // must not ghost the task (finish() must always run).
        if (bytes) { try { fs.appendFileSync(logPath, out, { mode: 0o600 }); } catch { /* bounded log is best-effort */ } }
      };
      try {
        child = this.spawn(this._python(), [checked.entrypoint, '--webmm-context-file', contextPath], {
          cwd: outputDir,
          env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' },
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          shell: false,
          windowsHide: true,
        });
      } catch {
        finish({ status: 'failed', code: null, failure: 'PROCESS_START_FAILED' });
        return;
      }
      const entry = this.running.get(runId);
      if (entry) {
        // WMM-20260930-04: MERGE cancel callback onto the existing tracked
        // entry (set by _startTask as { done }). Do NOT overwrite — the { done }
        // Promise is consumed by _awaitSlotFree to know when the task finishes.
        // Overwriting it caused a busy-loop in executeMulti.
        const tracked = entry.children.get(task.id);
        if (tracked) {
          tracked.cancel = () => { cancelled = true; terminate(); };
        } else {
          entry.children.set(task.id, { cancel: () => { cancelled = true; terminate(); } });
        }
      } else {
        // Legacy single-path direct _spawnTask call (no worker pool entry).
        this.running.set(runId, { child, cancel: () => { cancelled = true; terminate(); } });
      }
      this.queries.setTaskExecution(task.id, task.browser_instance_id, child.pid);
      child.stdout.on('data', write);
      child.stderr.on('data', write);
      const timeoutMs = Math.max(1, Math.floor(checked.manifest.timeoutSeconds * 1000));
      timer = setTimeout(() => { timedOut = true; terminate(); }, timeoutMs);
      cancelPoll = setInterval(() => {
        if (this.queries.getRun(runId).cancel_requested) { cancelled = true; terminate(); }
      }, 200);
      child.once('error', () => { flush(); finish({ status: 'failed', code: null, failure: 'PROCESS_FAILED' }); });
      child.once('close', (code) => {
        flush();
        finish(
          cancelled
            ? { status: 'cancelled', code, failure: null }
            : timedOut
              ? { status: 'timed_out', code, failure: 'TIMED_OUT' }
              : code === 0
                ? { status: 'completed', code, failure: null }
                : { status: 'failed', code, failure: 'PROCESS_FAILED' },
        );
      });
    });
  }

  cancel(runId) {
    const run = this.queries.requestCancel(runId);
    const entry = this.running.get(runId);
    if (entry) {
      // Multi-path: cancel all active children via their cancel callbacks.
      if (entry.children) {
        for (const tid of entry.active) {
          const tracked = entry.children.get(tid);
          if (tracked?.cancel) tracked.cancel();
        }
      } else if (entry.cancel) {
        // Legacy single-path entry.
        entry.cancel();
      }
      // Mark queued/waiting tasks as cancelled (transient cancelling then cancelled).
      const tasks = this.queries.getTasks(runId);
      for (const task of tasks) {
        if (['queued', 'waiting_lease'].includes(task.status)) {
          this.queries.markTask(task.id, 'cancelled', null, null);
        }
      }
    }
    return run;
  }

  // --- Reconciliation (WMM-20260930-04: multi-aware) ---
  async reconcile() {
    for (const run of this.queries.listRecoverable()) {
      const tasks = this.queries.getTasks(run.id);
      for (const task of tasks) {
        if (Number.isInteger(task.child_pgid) && task.child_pgid > 0) {
          try { process.kill(-task.child_pgid, 'SIGKILL'); } catch { /* process group is already gone */ }
        }
        try {
          fs.unlinkSync(path.join(this._runDir(run.id), task.id, 'context.json'));
        } catch { /* deterministic context was already removed */ }
        // Always owner-stop browser for any task that went through lifecycle
        // (browser_instance_id is set at submit). Best-effort if already gone.
        try {
          await this.browser.stop({
            profileId: task.profile_id,
            expectedOwnerType: 'automation',
            expectedOwnerId: `automation:${run.id}:${task.id}`,
          });
        } catch { /* owner-matching browser cleanup is best effort */ }
        this.queries.markTask(task.id, 'failed', null, 'INTERRUPTED_BY_RESTART');
      }
      this.queries.markRun(run.id, 'failed', 'INTERRUPTED_BY_RESTART');
    }
  }
}

module.exports = { AutomationV1Executor, validateManifestSnapshot, MAX_LOG_BYTES, MAX_TASKS_PER_RUN, DEFAULT_MAX_PARALLEL, GLOBAL_MAX_PARALLEL, leaseWaitBudgetMs };
