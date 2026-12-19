import type { PlayerApi } from '../actions/playerApi.js';
import type { AppConfig } from '../config.js';
import { logger } from '../logger.js';
import type { EditPipeline } from '../library/editPipeline.js';
import type { LibraryStore } from '../library/repo.js';
import { parseSkillDoc } from '../library/skillDocs.js';
import type { PerceptionService } from '../perception/service.js';
import { errorMessage, Interrupt, type InterruptPayload } from '../util/errors.js';
import { uniqueId } from '../util/ids.js';
import { throwIfInterrupted, type JobContext } from './context.js';
import type { EventBus } from './events.js';
import { buildModuleGraph } from './moduleGraph.js';
import type { SandboxHandle, SandboxOutcome, SandboxRunner, SandboxStatus } from './sandbox.js';
import type { TraceLog } from './traceLog.js';
import type { InterruptTagSpec } from './watcherTypes.js';
import type { WatcherEngine } from './watchers.js';

type JobStatus = 'running' | SandboxStatus;

export interface ManagedJob {
  id: string;
  skill: string;
  requested_name: string;
  version: string;
  status: JobStatus;
  ok: boolean | null;
  reason: string | null;
  error: string | null;
  result: unknown;
  interrupt: InterruptPayload | null;
  auto_watchers: string[];
  started_at: string;
  finished_at: string | null;
  duration_ms: number | null;
  params: Record<string, unknown>;
  coverage: string[];
  auto_rollback?: Record<string, unknown>;
}

interface ActiveRuntime {
  ctx: JobContext;
  abort: AbortController;
  handle: SandboxHandle;
  progressTimer: NodeJS.Timeout | null;
  lastProgressAt: number;
  lastProgressSig: string;
}

export interface JobDeps {
  config: AppConfig;
  store: LibraryStore;
  sandbox: SandboxRunner;
  pipeline: EditPipeline;
  traces: TraceLog;
  events: EventBus;
  api: PlayerApi;
  perception: PerceptionService;
  watchers: WatcherEngine;
  isConnected: () => boolean;
  builtinDir: string;
  libraryDir: string;
}

/**
 * Owns sandboxed skill runs. Each run gets a job id, auto-registered watchers
 * from its @interrupts header, step/time limits, and no-progress detection.
 * Completion records a real skill trace and feeds auto-rollback.
 */
export class JobManager {
  private readonly jobs = new Map<string, ManagedJob>();
  private readonly active = new Map<string, ActiveRuntime>();

  constructor(private readonly deps: JobDeps) {}

  publicJob(job: ManagedJob): Record<string, unknown> {
    return {
      job_id: job.id,
      skill: job.skill,
      requested_name: job.requested_name,
      version: job.version,
      status: job.status,
      ok: job.ok,
      reason: job.reason,
      error: job.error,
      result: job.result,
      interrupt: job.interrupt,
      auto_watchers: job.auto_watchers,
      started_at: job.started_at,
      finished_at: job.finished_at,
      duration_ms: job.duration_ms,
      params: job.params,
      coverage_functions: job.coverage.length,
      ...(job.auto_rollback ? { auto_rollback: job.auto_rollback } : {}),
    };
  }

  private async resolveSkillName(name: string): Promise<{ resolved: string; aliasedFrom?: string }> {
    const clean = name.trim().toLowerCase();
    const committed = await this.deps.store.readRel(this.deps.store.relSkill(clean));
    if (committed !== null) return { resolved: clean };
    const res = await this.deps.store.aliases.resolve(clean);
    if (!res.expired && !res.cycle && res.resolved !== clean) {
      const target = await this.deps.store.readRel(this.deps.store.relSkill(res.resolved));
      if (target !== null) return { resolved: res.resolved, aliasedFrom: clean };
    }
    return { resolved: clean };
  }

  private progressSignature(): string {
    try {
      const snap = this.deps.perception.conditionSnapshot();
      const inv = this.deps.api.inventory() as { items?: Array<{ name?: string; count?: number }> };
      const items = Array.isArray(inv.items)
        ? inv.items.map((i) => `${i.name ?? '?'}:${Number(i.count ?? 0)}`).sort().join(',')
        : '';
      if (!snap.connected) return 'offline';
      return `${snap.position.x.toFixed(2)},${snap.position.y.toFixed(2)},${snap.position.z.toFixed(2)}|${items}`;
    } catch {
      return 'unknown';
    }
  }

  private latestRunningJobId(): string | null {
    let latest: ManagedJob | null = null;
    for (const job of this.jobs.values()) {
      if (job.status === 'running' && (!latest || job.started_at > latest.started_at)) latest = job;
    }
    return latest?.id ?? null;
  }

  /** Interrupt one job (or the latest running job) with a watcher/agent payload. */
  interruptJob(jobId: string | undefined, payload: InterruptPayload): string | null {
    const id = jobId ?? this.latestRunningJobId();
    if (!id) return null;
    const job = this.jobs.get(id);
    const runtime = this.active.get(id);
    if (!job || !runtime || job.status !== 'running') return null;
    const fullPayload: InterruptPayload = { ...payload, job_id: id };
    if (!runtime.ctx.interrupt) {
      runtime.ctx.interrupt = fullPayload;
      job.interrupt = fullPayload;
      job.reason = fullPayload.reason;
      try {
        runtime.abort.abort();
      } catch {
        // ignore abort listener errors
      }
      runtime.handle.sendInterrupt(fullPayload, 2500);
    }
    return id;
  }

  /** MCP jobs_interrupt entry point with a default agent payload. */
  interrupt(jobId: string, reason = 'agent_interrupt'): Record<string, unknown> {
    const job = this.jobs.get(jobId);
    if (!job) return { ok: false, reason: 'job_not_found', job_id: jobId };
    if (job.status !== 'running') return { ok: false, reason: 'job_not_running', job_id: jobId, status: job.status };
    const interrupted = this.interruptJob(jobId, {
      reason,
      message: `Job ${jobId} interrupted by the agent (${reason}).`,
      source: 'agent',
      job_id: jobId,
    });
    if (!interrupted) return { ok: false, reason: 'job_not_running', job_id: jobId };
    return { ok: true, job_id: jobId, status: 'interrupt_requested', reason };
  }

  async runSkill(name: string, paramsInput: unknown): Promise<Record<string, unknown>> {
    const requested = String(name ?? '').trim().toLowerCase();
    if (!/^[a-z][a-z0-9_-]{1,39}$/.test(requested)) return { ok: false, reason: 'invalid_name', name: requested };
    if (!this.deps.isConnected()) {
      return { ok: false, reason: 'not_connected', note: 'Connect to the Minecraft server first (bot_connect).' };
    }
    let params: Record<string, unknown> = {};
    if (paramsInput !== undefined && paramsInput !== null) {
      if (typeof paramsInput !== 'object' || Array.isArray(paramsInput)) return { ok: false, reason: 'invalid_params', note: 'params must be a JSON object.' };
      params = paramsInput as Record<string, unknown>;
    }
    let paramsJson: string;
    try {
      paramsJson = JSON.stringify(params);
    } catch {
      return { ok: false, reason: 'invalid_params', note: 'params must be JSON-serializable.' };
    }
    if (paramsJson.length > 12000) return { ok: false, reason: 'params_too_large', max_bytes: 12000 };

    const { resolved, aliasedFrom } = await this.resolveSkillName(requested);
    const skillId = `library/skills/${resolved}.js`;
    const source = await this.deps.store.readRel(skillId);
    if (source === null) {
      return {
        ok: false,
        reason: 'skill_not_found',
        name: requested,
        note: 'Only committed skills can run. Drafts must pass skills_test and skills_commit first.',
      };
    }
    const docResult = parseSkillDoc(source, resolved);
    if (!docResult.ok || !docResult.doc) {
      return { ok: false, reason: 'invalid_doc_header', name: resolved, errors: docResult.errors };
    }
    const interrupts: InterruptTagSpec[] = docResult.doc.interrupts;
    const version = await this.deps.pipeline.skillVersion(resolved);
    const jobId = uniqueId('job');
    const startedAt = new Date();

    let graph;
    try {
      graph = await buildModuleGraph({
        libraryDir: this.deps.libraryDir,
        builtinDir: this.deps.builtinDir,
        entries: [skillId],
        aliases: await this.deps.store.aliases.load(),
      });
    } catch (error) {
      const msg = errorMessage(error);
      this.deps.traces.recordSkillRun({
        job_id: jobId,
        skill: resolved,
        version,
        ok: false,
        duration_ms: 0,
        failure_reason: 'graph_error',
        error: msg,
        coverage: [],
        params,
        result: null,
        interrupted: false,
        status: 'graph_error',
      });
      return { ok: false, reason: 'graph_error', name: resolved, error: msg };
    }

    const abort = new AbortController();
    const ctx: JobContext = {
      jobId,
      signal: abort.signal,
      interrupt: null,
      checkInterrupt: () => throwIfInterrupted(ctx),
    };

    const job: ManagedJob = {
      id: jobId,
      skill: resolved,
      requested_name: requested,
      version,
      status: 'running',
      ok: null,
      reason: null,
      error: null,
      result: null,
      interrupt: null,
      auto_watchers: [],
      started_at: startedAt.toISOString(),
      finished_at: null,
      duration_ms: null,
      params,
      coverage: [],
    };
    this.jobs.set(jobId, job);
    const autoWatchers = this.deps.watchers.registerAutoRules(jobId, interrupts);
    job.auto_watchers = autoWatchers;

    const callApi = async (method: string, args: Record<string, unknown>): Promise<unknown> => {
      throwIfInterrupted(ctx);
      try {
        return await this.deps.api.invoke(method, args, ctx);
      } catch (error) {
        if (error instanceof Interrupt) {
          if (!ctx.interrupt) ctx.interrupt = error.toPayload();
          throw error;
        }
        throw error;
      }
    };

    const handle = this.deps.sandbox.run({
      mode: 'skill',
      modules: graph.modules,
      resolutions: graph.resolutions,
      entry: skillId,
      params,
      timeoutMs: this.deps.config.limits.job_timeout_ms,
      maxSteps: this.deps.config.limits.max_steps,
      callApi,
    });

    const runtime: ActiveRuntime = {
      ctx,
      abort,
      handle,
      progressTimer: null,
      lastProgressAt: Date.now(),
      lastProgressSig: this.progressSignature(),
    };
    this.active.set(jobId, runtime);

    const noProgressMs = this.deps.config.limits.no_progress_seconds * 1000;
    runtime.progressTimer = setInterval(() => {
      if (job.status !== 'running' || !this.active.has(jobId)) return;
      const sig = this.progressSignature();
      if (sig !== runtime.lastProgressSig) {
        runtime.lastProgressSig = sig;
        runtime.lastProgressAt = Date.now();
        return;
      }
      if (Date.now() - runtime.lastProgressAt >= noProgressMs) {
        const message = `No progress for ${this.deps.config.limits.no_progress_seconds}s (position and inventory unchanged).`;
        const payload: InterruptPayload = { reason: 'no_progress', message, source: 'job', job_id: jobId };
        if (!ctx.interrupt) {
          ctx.interrupt = payload;
          job.interrupt = payload;
          try {
            abort.abort();
          } catch {
            // ignore
          }
        }
        handle.terminate('no_progress', message);
      }
    }, 500);
    runtime.progressTimer.unref?.();

    void handle.promise.then((outcome) => this.finishJob(job, runtime, outcome));
    this.pruneHistory();

    return {
      ok: true,
      job_id: jobId,
      skill: resolved,
      ...(aliasedFrom ? { requested_name: requested, aliased_from: aliasedFrom } : {}),
      version,
      status: 'running',
      auto_watchers: autoWatchers,
      timeout_ms: this.deps.config.limits.job_timeout_ms,
      max_steps: this.deps.config.limits.max_steps,
      note: 'Use jobs_status(job_id) or events_wait() to wait for job_finished / job_interrupted.',
    };
  }

  private pruneHistory(): void {
    const finished = [...this.jobs.values()].filter((j) => j.status !== 'running').sort((a, b) => (a.finished_at ?? '').localeCompare(b.finished_at ?? ''));
    while (this.jobs.size > 80 && finished.length > 0) {
      const victim = finished.shift();
      if (victim) this.jobs.delete(victim.id);
    }
  }

  private async finishJob(job: ManagedJob, runtime: ActiveRuntime, outcome: SandboxOutcome): Promise<void> {
    if (job.status !== 'running') return;
    const finishedAt = new Date();
    if (runtime.progressTimer) clearInterval(runtime.progressTimer);
    runtime.progressTimer = null;
    this.active.delete(job.id);
    this.deps.watchers.removeAutoRules(job.id);

    const interruptPayload = runtime.ctx.interrupt ?? outcome.interrupt ?? null;
    const status: JobStatus = outcome.status;
    const interrupted = status === 'interrupted';
    const ok = outcome.ok && status === 'completed';
    const reason = ok ? null : (interrupted ? (interruptPayload?.reason ?? 'interrupted') : (outcome.reason ?? status));
    const error = ok ? null : (interrupted ? (interruptPayload?.message ?? outcome.error ?? 'Job interrupted') : (outcome.error ?? null));
    const duration = Math.max(0, finishedAt.getTime() - new Date(job.started_at).getTime());

    job.status = status;
    job.ok = ok;
    job.reason = reason;
    job.error = error;
    job.result = outcome.result ?? null;
    job.interrupt = interruptPayload;
    job.coverage = outcome.coverage ?? [];
    job.finished_at = finishedAt.toISOString();
    job.duration_ms = duration;

    try {
      this.deps.traces.recordSkillRun({
        job_id: job.id,
        skill: job.skill,
        version: job.version,
        ok,
        duration_ms: duration,
        failure_reason: reason,
        error,
        coverage: job.coverage,
        params: job.params,
        result: job.result,
        interrupted,
        status,
      });
    } catch (traceError) {
      logger.warn('Failed to record skill run', errorMessage(traceError));
    }

    try {
      const rollout = await this.deps.pipeline.noteRealRun({
        skill: job.skill,
        version: job.version,
        ok,
        duration_ms: duration,
        failure_reason: reason,
        status,
      });
      if (rollout && rollout.rolled_back === true) {
        job.auto_rollback = {
          rolled_back: true,
          reason: rollout.reason ?? null,
          rollback_commit: rollout.rollback_commit ?? null,
          restored_from: rollout.restored_from ?? null,
          message: rollout.message ?? null,
        };
      }
    } catch (rolloutError) {
      logger.warn('Auto-rollback evaluation failed', errorMessage(rolloutError));
    }

    const eventBase = {
      job_id: job.id,
      skill: job.skill,
      ok,
      status,
      reason,
      duration_ms: duration,
    };
    if (interrupted) {
      this.deps.events.emit('job_interrupted', {
        ...eventBase,
        message: error,
        interrupt: interruptPayload,
      });
    }
    this.deps.events.emit('job_finished', {
      ...eventBase,
      ...(job.auto_rollback ? { auto_rollback: job.auto_rollback } : {}),
    });
  }

  status(jobId?: string): Record<string, unknown> {
    if (jobId) {
      const job = this.jobs.get(jobId);
      if (!job) return { ok: false, reason: 'job_not_found', job_id: jobId };
      return { ok: true, job: this.publicJob(job) };
    }
    const all = [...this.jobs.values()].sort((a, b) => b.started_at.localeCompare(a.started_at));
    const running = all.filter((j) => j.status === 'running');
    const recent = all.slice(0, 25);
    return {
      ok: true,
      active_count: running.length,
      running: running.map((j) => ({ job_id: j.id, skill: j.skill, status: j.status, started_at: j.started_at })),
      jobs: recent.map((j) => ({
        job_id: j.id,
        skill: j.skill,
        status: j.status,
        ok: j.ok,
        reason: j.reason,
        started_at: j.started_at,
        finished_at: j.finished_at,
        duration_ms: j.duration_ms,
      })),
    };
  }

  /** Interrupt every running job (used on shutdown/disconnect if requested). */
  interruptAll(reason: string, message: string): string[] {
    const ids: string[] = [];
    for (const [id, job] of this.jobs) {
      if (job.status !== 'running') continue;
      const interrupted = this.interruptJob(id, { reason, message, source: 'job', job_id: id });
      if (interrupted) ids.push(interrupted);
    }
    return ids;
  }
}
