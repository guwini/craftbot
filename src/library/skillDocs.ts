import { isWatcherCondition, parseInterruptTag, type InterruptTagSpec } from '../runtime/watcherTypes.js';

export interface SkillDoc {
  skill: string;
  desc: string;
  params: Record<string, unknown>;
  uses: string[];
  interrupts: InterruptTagSpec[];
}

export interface LibDoc {
  lib: string;
  desc: string;
  uses: string[];
}

export interface DocResult<T> {
  ok: boolean;
  doc?: T;
  errors: string[];
}

function headerLines(source: string): string[] | null {
  const match = /^\s*\/\*\*([\s\S]*?)\*\//.exec(source);
  if (!match) return null;
  return match[1]
    .split('\n')
    .map((line) => line.replace(/^\s*\*\s?/, '').trim())
    .filter((line) => line.length > 0);
}

function parseTags(source: string): Record<string, string[]> | null {
  const lines = headerLines(source);
  if (!lines) return null;
  const tags: Record<string, string[]> = {};
  for (const line of lines) {
    const match = /^@([a-z_]+)\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1];
    const value = match[2].trim();
    if (!tags[key]) tags[key] = [];
    tags[key].push(value);
  }
  return tags;
}

function splitList(value: string | undefined): string[] {
  if (!value) return [];
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === 'none') return [];
  return trimmed.split(',').map((part) => part.trim()).filter(Boolean);
}

export function parseSkillDoc(source: string, expectedName: string): DocResult<SkillDoc> {
  const tags = parseTags(source);
  if (!tags) return { ok: false, errors: ['missing doc header: start the file with /** ... */ containing @skill, @desc, @params, @uses, @interrupts'] };
  const errors: string[] = [];
  for (const required of ['skill', 'desc', 'params', 'uses', 'interrupts']) {
    if (!(required in tags)) errors.push(`doc header is missing @${required}`);
  }
  const skill = (tags.skill?.[0] ?? '').trim();
  if (skill && skill !== expectedName) errors.push(`@skill "${skill}" must equal the skill name "${expectedName}"`);
  const desc = (tags.desc?.[0] ?? '').trim();
  if (!desc) errors.push('@desc must not be empty');
  let params: Record<string, unknown> = {};
  const paramsRaw = (tags.params?.[0] ?? '').trim();
  if (paramsRaw) {
    try {
      const parsed = JSON.parse(paramsRaw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        errors.push('@params must be a JSON object (example parameter values)');
      } else {
        params = parsed as Record<string, unknown>;
      }
    } catch {
      errors.push('@params must be valid JSON on one line');
    }
  }
  const uses = splitList(tags.uses?.[0]);
  if (tags.uses && tags.uses[0].trim().length === 0) errors.push('@uses must list API methods or "none"');
  const interrupts: InterruptTagSpec[] = [];
  const interruptsRaw = (tags.interrupts?.[0] ?? '').trim();
  if (!interruptsRaw) {
    errors.push('@interrupts must list watcher conditions or "none"');
  } else if (interruptsRaw.toLowerCase() !== 'none') {
    for (const entry of splitList(interruptsRaw)) {
      const base = entry.split(':')[0];
      if (!isWatcherCondition(base)) {
        errors.push(`@interrupts has unknown watcher condition "${entry}"`);
        continue;
      }
      const parsed = parseInterruptTag(entry);
      if (!parsed) errors.push(`@interrupts entry "${entry}" must be <condition> or <condition>:<non-negative number>`);
      else interrupts.push(parsed);
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, errors: [], doc: { skill, desc, params, uses, interrupts } };
}

export function parseLibDoc(source: string, expectedName: string): DocResult<LibDoc> {
  const tags = parseTags(source);
  if (!tags) return { ok: false, errors: ['missing doc header: start lib modules with /** @lib <name> @desc ... */'] };
  const errors: string[] = [];
  if (!('lib' in tags)) errors.push('doc header is missing @lib');
  if (!('desc' in tags)) errors.push('doc header is missing @desc');
  const lib = (tags.lib?.[0] ?? '').trim();
  if (lib && lib !== expectedName) errors.push(`@lib "${lib}" must equal the lib name "${expectedName}"`);
  const desc = (tags.desc?.[0] ?? '').trim();
  if (!desc) errors.push('@desc must not be empty');
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, errors: [], doc: { lib, desc, uses: splitList(tags.uses?.[0]) } };
}

export function parseTestTarget(source: string, fallbackSkill: string): { target: string; errors: string[] } {
  const tags = parseTags(source);
  if (!tags) return { target: fallbackSkill, errors: ['missing doc header: start tests with /** @test-for <skill> @desc ... */'] };
  const errors: string[] = [];
  const target = (tags.test_for?.[0] ?? fallbackSkill).trim();
  if (!/^[a-z][a-z0-9_-]{1,39}$/.test(target)) errors.push('@test-for must name a valid skill');
  if (!tags.desc || !tags.desc[0]) errors.push('doc header is missing @desc');
  return { target, errors };
}
