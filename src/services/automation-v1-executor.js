'use strict';

const childProcess = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { getDataDir } = require('../core/data-dir');
const { createAutomationV1Queries, createBrowserLifecycleQueries, getDatabase } = require('../db');
const { createBrowserLifecycleService } = require('../browser-composition');

const PROJECT_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const HASH_RE = /^[a-f0-9]{64}$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_LOG_BYTES = 1024 * 1024;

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
    this.db = deps.db || getDatabase(); this.queries = deps.queries || createAutomationV1Queries(this.db); this.lifecycleQueries = deps.lifecycleQueries || createBrowserLifecycleQueries(this.db);
    this.spawn = deps.spawn || childProcess.spawn; this.automationRoot = deps.automationRoot || process.env.WEBMM_AUTOMATION_ROOT || '/automation';
    this.python = deps.python || process.env.WEBMM_AUTOMATION_PYTHON; this.dataDir = deps.dataDir || getDataDir(); this.browser = deps.browserLifecycle || createBrowserLifecycleService(deps); this.running = new Map();
  }
  _python() {
    if (!this.python || !path.isAbsolute(this.python)) throw safeError('EXECUTOR_UNAVAILABLE');
    let st = null;
    try { st = fs.statSync(this.python); } catch { throw safeError('EXECUTOR_UNAVAILABLE'); }
    if (!st.isFile() || (st.mode & 0o111) === 0) throw safeError('EXECUTOR_UNAVAILABLE');
    return this.python;
  }
  _runDir(runId) { return path.join(this.dataDir, 'automation-v1', 'runs', runId); }
  submit(request) {
    if (!request || typeof request !== 'object' || Array.isArray(request) || Object.keys(request).some((key) => !['snapshot', 'profileId'].includes(key))) throw safeError('INVALID_REQUEST');
    const { snapshot, profileId } = request;
    const checked = validateManifestSnapshot(snapshot, this.automationRoot);
    if (typeof profileId !== 'string' || !UUID_RE.test(profileId)) throw safeError('INVALID_REQUEST');
    this._python(); const id = crypto.randomUUID(); const now = new Date().toISOString(); const taskId = crypto.randomUUID(); const instanceId = crypto.randomUUID(); const ownerId = `automation:${id}:${taskId}`;
    try { this.lifecycleQueries.acquire(profileId, { ownerType: 'automation', ownerId, browserInstanceId: instanceId }); } catch (err) { if (err.code === 'PROFILE_BUSY') throw err; throw safeError('EXECUTOR_UNAVAILABLE'); }
    try {
      fs.mkdirSync(this._runDir(id), { recursive: true, mode: 0o700 });
      fs.chmodSync(this._runDir(id), 0o700);
      fs.writeFileSync(path.join(this._runDir(id), 'run.log'), '', { encoding: 'utf8', mode: 0o600 });
      this.queries.create(
        { id, projectId: checked.projectId, profileId, manifestSnapshot: JSON.stringify(snapshot), now },
        [{ id: taskId, runId: id, profileId, now }],
      );
      this.queries.setTaskExecution(taskId, instanceId, null);
    } catch (err) {
      // The lease exists before filesystem/DB setup to make a busy result
      // synchronous. No setup failure may leave that reservation active.
      try {
        this.lifecycleQueries.settleTerminal(instanceId, {
          state: 'failed',
          failureCode: 'EXECUTION_SETUP_FAILED',
        });
        this.lifecycleQueries.discardTerminalInstance?.(instanceId);
      } catch { /* release the reservation best-effort */ }
      throw err;
    }
    void this.execute(id, checked); return this.queries.getRun(id);
  }
  async execute(runId, checked = null) {
    const run = this.queries.getRun(runId); if (!run || this.running.has(runId)) return;
    try { checked = checked || validateManifestSnapshot(JSON.parse(run.manifest_snapshot), this.automationRoot); this._python(); } catch (err) { const task = this.queries.getTasks(runId)[0]; if (task) { try { this.lifecycleQueries.settleTerminal(task.browser_instance_id, { state: 'failed', failureCode: err.code || 'EXECUTOR_UNAVAILABLE' }); } catch { /* release is best effort */ } this.queries.markTask(task.id, 'failed', null, err.code || 'EXECUTOR_UNAVAILABLE'); } this.queries.markRun(runId, 'failed', err.code || 'EXECUTOR_UNAVAILABLE'); return; }
    this.queries.markRun(runId, 'running'); const task = this.queries.getTasks(runId)[0];
    if (this.queries.getRun(runId).cancel_requested) { try { this.lifecycleQueries.settleTerminal(task.browser_instance_id, { state: 'stopped' }); } catch { /* release is best effort */ } this.queries.markTask(task.id, 'cancelled'); this.queries.markRun(runId, 'cancelled'); return; }
    this.queries.markTask(task.id, 'running'); const result = await this._runTask(runId, task, checked);
    this.queries.markTask(task.id, result.status, result.code, result.failure);
    this.queries.markRun(runId, result.status, result.failure);
  }
  async _runTask(runId, task, checked) {
    const ownerId = `automation:${runId}:${task.id}`; let started; let contextPath = null;
    try { started = await this.browser.start({ profileId: task.profile_id, ownerType: 'automation', ownerId, browserInstanceId: task.browser_instance_id, preReserved: true }); } catch { return { status: 'failed', code: null, failure: 'BROWSER_START_FAILED' }; }
    try {
      const cdpEndpoint = await this.browser.runtime.getCdpEndpoint(started.browser_instance_id);
      if (this.queries.getRun(runId).cancel_requested) return { status: 'cancelled', code: null, failure: null };
      const outputDir = path.join(this._runDir(runId), task.id); fs.mkdirSync(outputDir, { recursive: true, mode: 0o700 }); fs.chmodSync(outputDir, 0o700);
      contextPath = path.join(outputDir, 'context.json');
      fs.writeFileSync(contextPath, JSON.stringify({ runId, runTaskId: task.id, profileId: task.profile_id, cdpEndpoint, outputDir }), { mode: 0o600 }); fs.chmodSync(contextPath, 0o600);
      return await this._spawnTask(runId, task, checked, contextPath, outputDir, cdpEndpoint);
    } catch { return { status: 'failed', code: null, failure: 'EXECUTION_SETUP_FAILED' }; } finally {
      if (contextPath) { try { fs.unlinkSync(contextPath); } catch { /* cleanup remains scoped */ } }
      try { await this.browser.stop({ profileId: task.profile_id, expectedOwnerType: 'automation', expectedOwnerId: ownerId }); } catch { /* scoped lifecycle cleanup is best effort */ }
    }
  }
  _spawnTask(runId, task, checked, contextPath, outputDir, cdpEndpoint) {
    return new Promise((resolve) => {
      let bytes = 0; let settled = false; let timedOut = false; let cancelled = false; let child; let timer = null; let cancelPoll = null;
      const finish = (result) => { if (!settled) { settled = true; clearTimeout(timer); clearInterval(cancelPoll); this.running.delete(runId); resolve(result); } };
      const terminate = () => { if (!child || child.exitCode !== null) return; try { process.kill(-child.pid, 'SIGTERM'); } catch { /* process group is already gone */ } setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* process group is already gone */ } }, 5000).unref(); };
      const logPath = path.join(this._runDir(runId), 'run.log');
      const secrets = [cdpEndpoint, contextPath].filter(Boolean);
      // Buffer a bounded complete stream so a private value split across
      // arbitrary stdout/stderr chunks cannot bypass redaction.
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
        if (bytes) fs.appendFileSync(logPath, out, { mode: 0o600 });
      };
      try { child = this.spawn(this._python(), [checked.entrypoint, '--webmm-context-file', contextPath], { cwd: outputDir, env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' }, detached: true, stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true }); } catch { finish({ status: 'failed', code: null, failure: 'PROCESS_START_FAILED' }); return; }
      this.running.set(runId, { child, cancel: () => { cancelled = true; terminate(); } }); this.queries.setTaskExecution(task.id, task.browser_instance_id, child.pid); child.stdout.on('data', write); child.stderr.on('data', write);
      const timeoutMs = Math.max(1, Math.floor(checked.manifest.timeoutSeconds * 1000)); timer = setTimeout(() => { timedOut = true; terminate(); }, timeoutMs); cancelPoll = setInterval(() => { if (this.queries.getRun(runId).cancel_requested) { cancelled = true; terminate(); } }, 200);
      child.once('error', () => { flush(); finish({ status: 'failed', code: null, failure: 'PROCESS_FAILED' }); }); child.once('close', (code) => { flush(); finish(cancelled ? { status: 'cancelled', code, failure: null } : timedOut ? { status: 'timed_out', code, failure: 'TIMED_OUT' } : code === 0 ? { status: 'completed', code, failure: null } : { status: 'failed', code, failure: 'PROCESS_FAILED' }); });
    });
  }
  cancel(runId) { const run = this.queries.requestCancel(runId); const active = this.running.get(runId); if (active) active.cancel(); return run; }
  async reconcile() { for (const run of this.queries.listRecoverable()) { const task = this.queries.getTasks(run.id)[0]; if (task && Number.isInteger(task.child_pgid) && task.child_pgid > 0) { try { process.kill(-task.child_pgid, 'SIGKILL'); } catch { /* process group is already gone */ } } if (task) { try { fs.unlinkSync(path.join(this._runDir(run.id), task.id, 'context.json')); } catch { /* deterministic context was already removed */ } try { await this.browser.stop({ profileId: task.profile_id, expectedOwnerType: 'automation', expectedOwnerId: `automation:${run.id}:${task.id}` }); } catch { /* owner-matching browser cleanup is best effort */ } this.queries.markTask(task.id, 'failed', null, 'INTERRUPTED_BY_RESTART'); } this.queries.markRun(run.id, 'failed', 'INTERRUPTED_BY_RESTART'); } }
}

module.exports = { AutomationV1Executor, validateManifestSnapshot, MAX_LOG_BYTES };
