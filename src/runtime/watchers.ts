import fsp from 'node:fs/promises';
import path from 'node:path';
import type { PlayerApi } from '../actions/playerApi.js';
import type { AppConfig } from '../config.js';
import { logger } from '../logger.js';
import type { LibraryStore } from '../library/repo.js';
import { errorMessage, type InterruptPayload } from '../util/errors.js';
import type { EventBus } from './events.js';
import type { PerceptionService } from '../perception/service.js';
import {
  conditionForInterruptTag,
  validateWatcherRule,
  watcherNameValid,
  WATCHER_BUILTINS,
  WATCHER_CONDITIONS,
  type InterruptTagSpec,
  type WatcherAction,
  type WatcherCondition,
  type WatcherRule,
} from './watcherTypes.js';

type RuleMap = Map<string, WatcherRule>;

interface ConditionSnapshot {
  connected: boolean;
  health: number;
  food: number;
  freeSlots: number;
  hostileInView: number;
  timeTicks: number;
  inLava: boolean;
  drowning: boolean;
  oxygen: number;
  position: { x: number; y: number; z: number };
  yaw: number;
}

/**
 * Background condition -> action watchers. Conditions are JSON data, not code.
 * Layers:
 *  - library/watchers/*.json persisted rules (written through watchers_set)
 *  - session rules (persistent=false)
 *  - auto rules registered for a job from the skill's @interrupts header
 * The engine also emits environment events (night_falling, hunger_low,
 * inventory_full, health_low, in_lava, drowning) on rising edges.
 */
export class WatcherEngine {
  private readonly libraryRules: RuleMap = new Map();
  private readonly sessionRules: RuleMap = new Map();
  private readonly autoRules: RuleMap = new Map();
  private readonly activeState = new Map<string, boolean>();
  private readonly lastTriggered = new Map<string, number>();
  private readonly envLatches = new Map<string, boolean>();
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private interruptJobFn: ((jobId: string | undefined, payload: InterruptPayload) => string | null) | null = null;

  constructor(
    private readonly config: AppConfig,
    private readonly store: LibraryStore,
    private readonly perception: PerceptionService,
    private readonly api: PlayerApi,
    private readonly events: EventBus,
  ) {}

  setJobInterruptHandler(fn: (jobId: string | undefined, payload: InterruptPayload) => string | null): void {
    this.interruptJobFn = fn;
  }

  private watchersDir(): string {
    return path.join(this.store.libraryDir, 'watchers');
  }

  async init(): Promise<void> {
    this.libraryRules.clear();
    let files: string[];
    try {
      files = await fsp.readdir(this.watchersDir());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const file of files.filter((f) => f.endsWith('.json')).sort()) {
      try {
        const raw = JSON.parse(await fsp.readFile(path.join(this.watchersDir(), file), 'utf8')) as unknown;
        const validation = validateWatcherRule(raw);
        if (!validation.ok || !validation.rule) {
          logger.warn('Ignoring invalid persisted watcher rule', { file, errors: validation.errors });
          continue;
        }
        const rule: WatcherRule = { ...validation.rule, persistent: true, source: 'library' };
        this.libraryRules.set(rule.name, rule);
      } catch (error) {
        logger.warn('Ignoring unreadable persisted watcher rule', { file, error: errorMessage(error) });
      }
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch((error) => logger.debug('Watcher tick failed', errorMessage(error)));
    }, this.config.watchers.tick_ms);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Register the watchers declared by a skill's @interrupts tags for one job. */
  registerAutoRules(jobId: string, tags: InterruptTagSpec[]): string[] {
    const names: string[] = [];
    tags.forEach((tag, index) => {
      const name = `auto_${jobId}_${index}`;
      const rule: WatcherRule = {
        name,
        condition: conditionForInterruptTag(tag),
        actions: [{
          type: 'interrupt_job',
          message: `Skill watcher (${tag.condition}) triggered. Stop and reassess.`,
        }],
        cooldown_ms: 0,
        persistent: false,
        source: 'auto',
        job_id: jobId,
      };
      this.autoRules.set(name, rule);
      this.activeState.delete(name);
      this.lastTriggered.delete(name);
      names.push(name);
    });
    return names;
  }

  removeAutoRules(jobId: string): void {
    for (const [name, rule] of [...this.autoRules]) {
      if (rule.job_id === jobId) {
        this.autoRules.delete(name);
        this.activeState.delete(name);
        this.lastTriggered.delete(name);
      }
    }
  }

  private allRules(): Array<{ rule: WatcherRule; map: RuleMap }> {
    return [
      ...[...this.sessionRules.values()].map((rule) => ({ rule, map: this.sessionRules })),
      ...[...this.libraryRules.values()].map((rule) => ({ rule, map: this.libraryRules })),
      ...[...this.autoRules.values()].map((rule) => ({ rule, map: this.autoRules })),
    ];
  }

  private sanitize(rule: WatcherRule): Record<string, unknown> {
    return {
      name: rule.name,
      condition: rule.condition,
      actions: rule.actions,
      cooldown_ms: rule.cooldown_ms ?? this.config.watchers.default_cooldown_ms,
      persistent: rule.persistent !== false,
      source: rule.source ?? 'session',
      ...(rule.job_id ? { job_id: rule.job_id } : {}),
    };
  }

  list(): Record<string, unknown> {
    const rules = this.allRules().map(({ rule }) => this.sanitize(rule));
    return {
      ok: true,
      rules,
      conditions: [...WATCHER_CONDITIONS],
      builtins: [...WATCHER_BUILTINS],
      note: 'Rules trigger on the rising edge of their condition (then respect cooldown_ms). Skills can auto-register watchers with @interrupts; those live only for the job.',
    };
  }

  private async commitWatcherChange(paths: string[], message: string): Promise<string | null> {
    try {
      return await this.store.commitPaths(paths, message);
    } catch (error) {
      const text = errorMessage(error);
      if (/nothing_to_commit/i.test(text)) return null;
      logger.warn('Failed to commit watcher change', text);
      return null;
    }
  }

  async setRule(input: { rule?: unknown; action?: unknown; name?: unknown; scope?: unknown; rest?: Record<string, unknown> }): Promise<Record<string, unknown>> {
    const action = typeof input.action === 'string' ? input.action : 'set';
    if (action === 'set') {
      const rawRule = input.rule !== undefined ? input.rule : input.rest;
      const validation = validateWatcherRule(rawRule);
      if (!validation.ok || !validation.rule) return { ok: false, reason: 'invalid_rule', errors: validation.errors };
      const parsed = validation.rule;
      if (this.autoRules.has(parsed.name)) return { ok: false, reason: 'name_reserved', note: 'auto_ names are reserved for job watchers.' };
      const persistent = parsed.persistent !== false;
      const rule: WatcherRule = { ...parsed, persistent, source: persistent ? 'library' : 'session' };
      this.activeState.delete(rule.name);
      this.lastTriggered.delete(rule.name);
      if (persistent) {
        const rel = `watchers/${rule.name}.json`;
        const serialized = `${JSON.stringify({ ...parsed, persistent: true }, null, 2)}\n`;
        const before = await this.store.readRel(rel);
        await this.store.writeRel(rel, serialized);
        const commit = before === serialized ? null : await this.commitWatcherChange([rel], `watchers: set ${rule.name}`);
        this.sessionRules.delete(rule.name);
        this.libraryRules.set(rule.name, rule);
        return { ok: true, persisted: true, commit, rule: this.sanitize(rule) };
      }
      const before = await this.store.readRel(`watchers/${rule.name}.json`);
      if (before !== null) {
        await this.store.removeRel(`watchers/${rule.name}.json`);
        await this.commitWatcherChange([`watchers/${rule.name}.json`], `watchers: remove ${rule.name} (now session-only)`);
        this.libraryRules.delete(rule.name);
      }
      this.sessionRules.set(rule.name, rule);
      return { ok: true, persisted: false, rule: this.sanitize(rule) };
    }
    if (action === 'remove') {
      const name = typeof input.name === 'string' ? input.name.trim().toLowerCase() : '';
      if (!watcherNameValid(name)) return { ok: false, reason: 'invalid_name' };
      if (this.autoRules.has(name)) return { ok: false, reason: 'cannot_remove_auto_rule', note: 'Job watchers are removed when the job ends.' };
      const removedSession = this.sessionRules.delete(name);
      let removedLibrary = false;
      const rel = `watchers/${name}.json`;
      if ((await this.store.readRel(rel)) !== null) {
        await this.store.removeRel(rel);
        await this.commitWatcherChange([rel], `watchers: remove ${name}`);
        removedLibrary = true;
      }
      removedLibrary = this.libraryRules.delete(name) || removedLibrary;
      this.activeState.delete(name);
      this.lastTriggered.delete(name);
      if (!removedSession && !removedLibrary) return { ok: false, reason: 'watcher_not_found', name };
      return { ok: true, removed: { name, session: removedSession, library: removedLibrary } };
    }
    if (action === 'clear') {
      const scope = typeof input.scope === 'string' ? input.scope : 'session';
      if (!['session', 'library', 'all'].includes(scope)) return { ok: false, reason: 'invalid_scope', allowed: ['session', 'library', 'all'] };
      const removed: { session: string[]; library: string[] } = { session: [], library: [] };
      if (scope === 'session' || scope === 'all') {
        removed.session = [...this.sessionRules.keys()];
        for (const name of removed.session) {
          this.sessionRules.delete(name);
          this.activeState.delete(name);
          this.lastTriggered.delete(name);
        }
      }
      if (scope === 'library' || scope === 'all') {
        let files: string[] = [];
        try {
          files = (await fsp.readdir(this.watchersDir())).filter((f) => f.endsWith('.json'));
        } catch {
          files = [];
        }
        const paths: string[] = [];
        for (const file of files) {
          const rel = `watchers/${file}`;
          await this.store.removeRel(rel);
          paths.push(rel);
          const name = file.replace(/\.json$/, '');
          if (this.libraryRules.delete(name)) removed.library.push(name);
          this.activeState.delete(name);
          this.lastTriggered.delete(name);
        }
        if (paths.length > 0) await this.commitWatcherChange(paths, 'watchers: clear library rules');
      }
      return { ok: true, scope, removed };
    }
    return { ok: false, reason: 'invalid_action', allowed: ['set', 'remove', 'clear'] };
  }

  private async nearestHostileDistance(): Promise<number | null> {
    const records = this.perception.observed.listEntities(this.perception.dimension(), { inViewOnly: true, limit: 50 });
    let best: number | null = null;
    for (const record of records) {
      if (record.kind !== 'hostile') continue;
      const d = Number(record.last_distance);
      if (!Number.isFinite(d)) continue;
      if (best === null || d < best) best = d;
    }
    return best;
  }

  private async matches(condition: WatcherCondition, snap: ConditionSnapshot): Promise<boolean> {
    if (!snap.connected) return false;
    switch (condition.type) {
      case 'hostile_in_view': {
        if (snap.hostileInView <= 0) return false;
        if (condition.within_distance === undefined) return true;
        const nearest = await this.nearestHostileDistance();
        return nearest !== null && nearest <= condition.within_distance;
      }
      case 'health_low':
        return snap.health < (condition.below ?? 8);
      case 'hunger_low':
        return snap.food < (condition.below ?? 6);
      case 'inventory_full':
        return snap.freeSlots <= (condition.max_free_slots ?? 0);
      case 'night_falling': {
        const t = ((snap.timeTicks % 24000) + 24000) % 24000;
        return t >= 12500 && t <= 23500;
      }
      case 'in_lava':
        return snap.inLava;
      case 'drowning':
        if (snap.drowning) return true;
        return condition.max_air !== undefined && snap.oxygen <= condition.max_air && snap.oxygen < 300;
      default:
        return false;
    }
  }

  private emitEnvironmentEvents(snap: ConditionSnapshot): void {
    const update = (key: string, active: boolean, emit: () => void): void => {
      const was = this.envLatches.get(key) ?? false;
      if (!snap.connected) {
        this.envLatches.set(key, false);
        return;
      }
      if (active && !was) emit();
      this.envLatches.set(key, active);
    };
    const timeTicks = ((snap.timeTicks % 24000) + 24000) % 24000;
    update('night_falling', timeTicks >= 12500 && timeTicks <= 23500, () => {
      const status = this.perception.status();
      this.events.emit('night_falling', { time: status.time ?? 'night', note: 'Night is falling. Hostile mobs can spawn.' });
    });
    update('hunger_low', snap.food < 6, () => {
      this.events.emit('hunger_low', { food: snap.food, note: 'Hunger is low; eat soon.' });
    });
    update('health_low', snap.health < 8, () => {
      this.events.emit('health_low', { health: snap.health, note: 'Health is low.' });
    });
    update('inventory_full', snap.freeSlots <= 0, () => {
      this.events.emit('inventory_full', { free_slots: snap.freeSlots });
    });
    update('in_lava', snap.inLava, () => {
      this.events.emit('in_lava', { note: 'You are in lava.' });
    });
    update('drowning', snap.drowning || snap.oxygen <= 0, () => {
      this.events.emit('drowning', { oxygen: snap.oxygen, note: 'Air supply is gone.' });
    });
  }

  private async runAction(rule: WatcherRule, action: WatcherAction): Promise<{ result: Record<string, unknown>; interruptedJob: string | null }> {
    if (action.type === 'interrupt_job') {
      if (!this.interruptJobFn) return { result: { type: 'interrupt_job', ok: false, reason: 'no_job_controller' }, interruptedJob: null };
      const requestedId = rule.job_id;
      const payload: InterruptPayload = {
        reason: `watcher_${rule.condition.type}`,
        message: action.message ?? `Watcher ${rule.name} triggered (${rule.condition.type}). Stop and reassess.`,
        source: 'watcher',
        watcher: rule.name,
        ...(requestedId ? { job_id: requestedId } : {}),
      };
      const interrupted = this.interruptJobFn(requestedId, payload);
      return {
        result: { type: 'interrupt_job', ok: Boolean(interrupted), job_id: interrupted },
        interruptedJob: interrupted,
      };
    }
    if (action.type === 'notify') {
      this.events.emit('watcher_notify', {
        watcher: rule.name,
        message: action.message ?? `Watcher ${rule.name} triggered.`,
        condition: rule.condition,
        source: rule.source ?? 'session',
        ...(rule.job_id ? { job_id: rule.job_id } : {}),
      });
      return { result: { type: 'notify', ok: true, message: action.message ?? '' }, interruptedJob: null };
    }
    if (action.type === 'run_builtin') {
      try {
        const res = await this.api.invoke(action.builtin as string, action.args ?? {});
        return { result: { type: 'run_builtin', builtin: action.builtin, ok: Boolean(res.ok), result: res }, interruptedJob: null };
      } catch (error) {
        return { result: { type: 'run_builtin', builtin: action.builtin, ok: false, error: errorMessage(error) }, interruptedJob: null };
      }
    }
    return { result: { type: 'unknown', ok: false }, interruptedJob: null };
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      this.perception.refresh(false);
      const snap = this.perception.conditionSnapshot() as ConditionSnapshot;
      this.emitEnvironmentEvents(snap);
      if (!snap.connected) {
        for (const key of this.activeState.keys()) this.activeState.set(key, false);
        return;
      }
      const now = Date.now();
      for (const { rule } of this.allRules()) {
        const active = await this.matches(rule.condition, snap);
        const was = this.activeState.get(rule.name) ?? false;
        if (!active) {
          this.activeState.set(rule.name, false);
          continue;
        }
        if (was) continue;
        this.activeState.set(rule.name, true);
        const cooldown = rule.cooldown_ms ?? this.config.watchers.default_cooldown_ms;
        if (cooldown > 0 && now - (this.lastTriggered.get(rule.name) ?? 0) < cooldown) continue;
        this.lastTriggered.set(rule.name, now);
        const actionResults: Array<Record<string, unknown>> = [];
        let interruptedJob: string | null = null;
        for (const action of rule.actions) {
          const outcome = await this.runAction(rule, action);
          actionResults.push(outcome.result);
          if (outcome.interruptedJob) interruptedJob = outcome.interruptedJob;
        }
        this.events.emit('watcher_triggered', {
          watcher: rule.name,
          condition: rule.condition,
          source: rule.source ?? 'session',
          actions: actionResults,
          ...(interruptedJob ? { job_id: interruptedJob } : {}),
          ...(rule.job_id ? { skill_job_id: rule.job_id } : {}),
        });
      }
    } finally {
      this.ticking = false;
    }
  }

  /** Debug/testing helper: expose current rule names. */
  ruleNames(): { session: string[]; library: string[]; auto: string[] } {
    return {
      session: [...this.sessionRules.keys()].sort(),
      library: [...this.libraryRules.keys()].sort(),
      auto: [...this.autoRules.keys()].sort(),
    };
  }
}
