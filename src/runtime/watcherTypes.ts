export const WATCHER_CONDITIONS = [
  'hostile_in_view',
  'health_low',
  'hunger_low',
  'inventory_full',
  'night_falling',
  'in_lava',
  'drowning',
] as const;

export type WatcherConditionType = (typeof WATCHER_CONDITIONS)[number];

export const WATCHER_BUILTINS = ['eat', 'equip_best_tool'] as const;

export interface WatcherCondition {
  type: WatcherConditionType;
  below?: number;
  max_free_slots?: number;
  max_air?: number;
  within_distance?: number;
}

export interface WatcherAction {
  type: 'interrupt_job' | 'notify' | 'run_builtin';
  message?: string;
  builtin?: 'eat' | 'equip_best_tool';
  args?: Record<string, unknown>;
}

export interface WatcherRule {
  name: string;
  condition: WatcherCondition;
  actions: WatcherAction[];
  cooldown_ms?: number;
  persistent?: boolean;
  source?: 'library' | 'session' | 'auto';
  job_id?: string;
}

export interface InterruptTagSpec {
  condition: WatcherConditionType;
  param?: number;
}

export function isWatcherCondition(value: string): value is WatcherConditionType {
  return (WATCHER_CONDITIONS as readonly string[]).includes(value);
}

export function watcherNameValid(name: string): boolean {
  return /^[a-z][a-z0-9_-]{1,39}$/.test(name);
}

/** Parse "@interrupts health_low:10, hostile_in_view" entries. */
export function parseInterruptTag(raw: string): InterruptTagSpec | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === 'none') return null;
  const [name, paramRaw] = trimmed.split(':');
  if (!isWatcherCondition(name)) return null;
  if (paramRaw === undefined || paramRaw === '') return { condition: name };
  const param = Number(paramRaw);
  if (!Number.isFinite(param) || param < 0) return null;
  return { condition: name, param };
}

export function conditionForInterruptTag(tag: InterruptTagSpec): WatcherCondition {
  switch (tag.condition) {
    case 'health_low':
      return { type: 'health_low', below: tag.param ?? 8 };
    case 'hunger_low':
      return { type: 'hunger_low', below: tag.param ?? 6 };
    case 'inventory_full':
      return { type: 'inventory_full', max_free_slots: tag.param ?? 0 };
    case 'drowning':
      return { type: 'drowning', max_air: tag.param ?? 0 };
    case 'hostile_in_view':
      return { type: 'hostile_in_view', ...(tag.param !== undefined ? { within_distance: tag.param } : {}) };
    default:
      return { type: tag.condition };
  }
}

export interface WatcherValidation {
  ok: boolean;
  errors: string[];
  rule?: WatcherRule;
}

/** Validate condition/action JSON data for watchers_set. */
export function validateWatcherRule(input: unknown): WatcherValidation {
  const errors: string[] = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, errors: ['rule must be an object'] };
  const raw = input as Record<string, unknown>;
  const name = typeof raw.name === 'string' ? raw.name.trim().toLowerCase() : '';
  if (!watcherNameValid(name)) errors.push('name must match ^[a-z][a-z0-9_-]{1,39}$');
  const condRaw = raw.condition;
  if (!condRaw || typeof condRaw !== 'object' || Array.isArray(condRaw)) {
    errors.push('condition must be an object such as {"type":"health_low","below":8}');
  }
  const c = (condRaw && typeof condRaw === 'object' ? condRaw : {}) as Record<string, unknown>;
  const type = typeof c.type === 'string' ? c.type : '';
  if (!isWatcherCondition(type)) {
    errors.push(`condition.type must be one of: ${WATCHER_CONDITIONS.join(', ')}`);
  }
  const condition: WatcherCondition = { type: type as WatcherConditionType };
  const numberField = (key: string, min: number, max: number, fallback: number): number => {
    const value = c[key];
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
      errors.push(`condition.${key} must be a number between ${min} and ${max}`);
      return fallback;
    }
    return value;
  };
  if (type === 'health_low') condition.below = numberField('below', 1, 19, 8);
  if (type === 'hunger_low') condition.below = numberField('below', 1, 19, 6);
  if (type === 'inventory_full') condition.max_free_slots = numberField('max_free_slots', 0, 36, 0);
  if (type === 'drowning') condition.max_air = numberField('max_air', 0, 300, 0);
  if (type === 'hostile_in_view' && c.within_distance !== undefined) condition.within_distance = numberField('within_distance', 1, 64, 32);

  const actionsRaw = raw.actions;
  const actions: WatcherAction[] = [];
  if (!Array.isArray(actionsRaw) || actionsRaw.length === 0) {
    errors.push('actions must be a non-empty array');
  } else {
    if (actionsRaw.length > 4) errors.push('at most 4 actions are allowed');
    for (const [index, aRaw] of actionsRaw.slice(0, 4).entries()) {
      if (!aRaw || typeof aRaw !== 'object' || Array.isArray(aRaw)) {
        errors.push(`actions[${index}] must be an object`);
        continue;
      }
      const a = aRaw as Record<string, unknown>;
      if (a.type === 'interrupt_job') {
        actions.push({ type: 'interrupt_job', ...(typeof a.message === 'string' ? { message: a.message.slice(0, 300) } : {}) });
      } else if (a.type === 'notify') {
        if (typeof a.message !== 'string' || a.message.trim().length === 0) errors.push(`actions[${index}].message is required for notify`);
        else actions.push({ type: 'notify', message: a.message.trim().slice(0, 300) });
      } else if (a.type === 'run_builtin') {
        if (typeof a.builtin !== 'string' || !(WATCHER_BUILTINS as readonly string[]).includes(a.builtin)) {
          errors.push(`actions[${index}].builtin must be one of: ${WATCHER_BUILTINS.join(', ')}`);
        } else {
          const args = a.args && typeof a.args === 'object' && !Array.isArray(a.args) ? (a.args as Record<string, unknown>) : {};
          actions.push({ type: 'run_builtin', builtin: a.builtin as 'eat' | 'equip_best_tool', args });
        }
      } else {
        errors.push(`actions[${index}].type must be interrupt_job, notify, or run_builtin`);
      }
    }
  }

  let cooldown: number | undefined;
  if (raw.cooldown_ms !== undefined) {
    if (typeof raw.cooldown_ms !== 'number' || !Number.isFinite(raw.cooldown_ms) || raw.cooldown_ms < 0 || raw.cooldown_ms > 3600000) {
      errors.push('cooldown_ms must be a number between 0 and 3600000');
    } else {
      cooldown = Math.floor(raw.cooldown_ms);
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    errors: [],
    rule: {
      name,
      condition,
      actions,
      ...(cooldown !== undefined ? { cooldown_ms: cooldown } : {}),
      persistent: raw.persistent !== false,
    },
  };
}
