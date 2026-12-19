import path from 'node:path';
import type { AgentRole, AppConfig } from '../config.js';
import { logger } from '../logger.js';
import type { EventBus } from '../runtime/events.js';
import type { TraceLog } from '../runtime/traceLog.js';
import { errorMessage } from '../util/errors.js';
import { readJson, writeJsonAtomic } from '../util/fs.js';
import {
  makeAliasEntry,
  resolveAlias,
  type AliasMap,
} from './aliases.js';
import { extractFunctions } from './instrumentation.js';
import type { DraftKind, DraftRecord, LibraryStore } from './repo.js';
import { parseTestTarget } from './skillDocs.js';
import {
  formatGateIssues,
  runStaticGate,
  SKILL_NAME_PATTERN,
  type GateIssue,
} from './staticGate.js';
import type { SkillTestRunner, TestRunResult } from './testRunner.js';

type ContentKind = 'skill' | 'lib' | 'test';
type DeleteKind = 'skill' | 'lib' | 'test';
type Result = Record<string, unknown> & { ok: boolean; reason: string | null };

interface RolloutRecord {
  skill: string;
  version: string;
  previous_version: string;
  previous_commit: string;
  previous_stats: { runs: number; successes: number; success_rate: number; avg_duration_ms: number } | null;
  eligible: boolean;
  runs: number;
  successes: number;
  durations: number[];
  failure_reasons: string[];
  done: boolean;
  rolled_back: boolean;
  created_at: string;
  auto_rollback_error?: string;
  note?: string;
}

interface RolloutMap {
  [skill: string]: RolloutRecord;
}

function ok(extra: Record<string, unknown> = {}): Result {
  return { ok: true, reason: null, ...extra };
}

function fail(reason: string, extra: Record<string, unknown> = {}): Result {
  return { ok: false, reason, ...extra };
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * All library mutations pass through here: write/patch/rename/delete create
 * drafts, the static gate checks them, mocked sandbox tests run, and
 * skills_commit applies files atomically to git main with previous-version
 * tags. Rollback and regression auto-rollback also live here.
 */
export class EditPipeline {
  private curatorBudgetUsed = 0;

  constructor(
    private readonly store: LibraryStore,
    private readonly testRunner: SkillTestRunner,
    private readonly traces: TraceLog,
    private readonly config: AppConfig,
    private readonly events: EventBus,
  ) {}

  private relFor(kind: ContentKind, name: string): string {
    if (kind === 'skill') return this.store.relSkill(name);
    if (kind === 'lib') return this.store.relLib(name);
    return this.store.relTest(name);
  }

  async skillVersion(name: string): Promise<string> {
    try {
      const raw = await this.store.git.raw(['log', '-1', '--format=%H', '--', this.store.relSkill(name)]);
      const hash = raw.trim();
      return hash || (await this.store.head());
    } catch {
      return this.store.head();
    }
  }

  private async resolveExistingSkillName(name: string): Promise<string> {
    const clean = name.trim().toLowerCase();
    const committed = await this.store.readRel(this.store.relSkill(clean));
    const draft = await this.store.getDraft('skill', clean);
    if (committed !== null || draft) return clean;
    const res = await this.store.aliases.resolve(clean);
    if (!res.expired && !res.cycle && res.resolved !== clean) {
      const targetCommitted = await this.store.readRel(this.store.relSkill(res.resolved));
      const targetDraft = await this.store.getDraft('skill', res.resolved);
      if (targetCommitted !== null || targetDraft) return res.resolved;
    }
    return clean;
  }

  private async curatorUsageError(role: AgentRole, kind: 'skill' | 'lib' | 'test' | 'rename', name: string): Promise<Result | null> {
    if (role !== 'curator') return null;
    const runs = kind === 'lib' ? this.traces.getTotalSkillRuns() : this.traces.getSkillRunCount(name);
    if (runs <= 0) {
      return fail('curator_requires_usage_data', {
        name,
        detail: kind === 'lib'
          ? 'Curator may touch library helpers only after the library has real skill-run data (at least one real run).'
          : 'Curator may only touch skills with real usage data (skills_run traces).',
      });
    }
    return null;
  }

  private curatorBudgetError(role: AgentRole): Result | null {
    if (role !== 'curator') return null;
    if (this.curatorBudgetUsed >= this.config.library.curator_change_budget) {
      return fail('curator_budget_exceeded', {
        budget: this.config.library.curator_change_budget,
        used: this.curatorBudgetUsed,
      });
    }
    return null;
  }

  private async deadCodeRemovalCheck(name: string, oldSource: string, newSource: string): Promise<Result | null> {
    const moduleId = `library/skills/${name}.js`;
    const oldFns = extractFunctions(oldSource, moduleId);
    const newNames = new Set(extractFunctions(newSource, moduleId).map((f) => f.name));
    const removed = oldFns.filter((f) => !newNames.has(f.name));
    if (removed.length === 0) return null;
    const runs = this.traces.getSkillRunCount(name);
    // A skill that has never run has no dead-code evidence yet; rewriting it
    // before its first real use is allowed. After real runs, uncovered
    // functions may only be removed once the coverage threshold is reached.
    if (runs === 0) return null;
    const minUses = this.config.library.analysis.min_real_uses;
    const coveredIds = this.traces.getCoveredFunctionIds(name);
    const blocked = removed.filter((f) => !coveredIds.has(f.id) && runs < minUses).map((f) => f.name);
    if (blocked.length === 0) return null;
    return fail('dead_code_removal_not_allowed', {
      skill: name,
      removed_functions: blocked,
      real_runs: runs,
      threshold: minUses,
      note: 'A function with no recorded coverage cannot be removed until the skill has at least the coverage threshold of real runs (or has recorded coverage).',
    });
  }

  private testTargetIssue(name: string, source: string): GateIssue | null {
    const parsed = parseTestTarget(source, name);
    if (parsed.target !== name) {
      return { code: 'doc_header', message: `@test-for must equal the test's skill name "${name}" (got "${parsed.target}")`, line: 1 };
    }
    return null;
  }

  // ---------- Draft creation ----------

  private async validateContent(kind: ContentKind, name: string, code: string, role: AgentRole): Promise<Result | null> {
    if (!SKILL_NAME_PATTERN.test(name)) return fail('invalid_name', { name });
    if (typeof code !== 'string' || code.length === 0) return fail('empty_code');
    const gate = runStaticGate(code, { kind, name });
    const issues = [...gate.issues];
    if (kind === 'test') {
      const issue = this.testTargetIssue(name, code);
      if (issue) issues.push(issue);
    }
    if (issues.length > 0) {
      return fail('static_gate_failed', { kind, name, issues, summary: formatGateIssues(issues) });
    }
    if (kind === 'test') {
      const skillCommitted = await this.store.readRel(this.store.relSkill(name));
      const skillDraft = await this.store.getDraft('skill', name);
      if (skillCommitted === null && !skillDraft) return fail('skill_not_found', { name, note: 'Write the skill draft before its test.' });
    }
    const curatorErr = await this.curatorUsageError(role, kind, name);
    if (curatorErr) return curatorErr;
    if (kind === 'skill') {
      const committed = await this.store.readRel(this.store.relSkill(name));
      if (committed !== null) {
        const removalErr = await this.deadCodeRemovalCheck(name, committed, code);
        if (removalErr) return removalErr;
      }
    }
    return null;
  }

  async writeDraft(args: { kind?: ContentKind; name: string; code: string; role: AgentRole }): Promise<Result> {
    const kind = args.kind ?? 'skill';
    if (!['skill', 'lib', 'test'].includes(kind)) return fail('invalid_kind', { allowed: ['skill', 'lib', 'test'] });
    const name = args.name.trim().toLowerCase();
    const err = await this.validateContent(kind, name, args.code, args.role);
    if (err) return err;
    const existing = await this.store.getDraft(kind, name);
    const now = new Date().toISOString();
    const draft: DraftRecord = {
      kind,
      name,
      code: args.code,
      base_commit: await this.store.head(),
      created_at: existing?.created_at ?? now,
      updated_at: now,
    };
    await this.store.putDraft(draft);
    return ok({
      kind,
      name,
      draft: { kind, name, updated_at: now },
      static_check: 'passed',
      next: kind === 'test' ? 'Run skills_test or skills_commit.' : 'Run skills_test, then skills_commit.',
    });
  }

  async patchDraft(args: { kind?: ContentKind; name: string; find: string; replace: string; all?: boolean; role: AgentRole }): Promise<Result> {
    const kind = args.kind ?? 'skill';
    if (!['skill', 'lib', 'test'].includes(kind)) return fail('invalid_kind', { allowed: ['skill', 'lib', 'test'] });
    const name = args.name.trim().toLowerCase();
    if (typeof args.find !== 'string' || args.find.length === 0) return fail('invalid_patch', { note: 'find must be a non-empty string.' });
    if (typeof args.replace !== 'string') return fail('invalid_patch', { note: 'replace must be a string.' });
    const draft = await this.store.getDraft(kind, name);
    const committed = await this.store.readRel(this.relFor(kind, name));
    const base = draft?.code ?? committed;
    if (base === null || base === undefined) return fail(`${kind}_not_found`, { name });
    if (!base.includes(args.find)) {
      return fail('patch_target_not_found', { kind, name, note: 'find text was not found in the current draft or committed file.' });
    }
    const next = args.all ? base.split(args.find).join(args.replace) : base.replace(args.find, () => args.replace);
    return this.writeDraft({ kind, name, code: next, role: args.role });
  }

  async renameDraft(args: { name: string; newName: string; role: AgentRole }): Promise<Result> {
    const oldName = args.name.trim().toLowerCase();
    const newName = args.newName.trim().toLowerCase();
    if (!SKILL_NAME_PATTERN.test(oldName) || !SKILL_NAME_PATTERN.test(newName)) return fail('invalid_name');
    if (oldName === newName) return fail('invalid_rename', { note: 'old and new names must differ.' });
    const oldCommitted = await this.store.readRel(this.store.relSkill(oldName));
    const oldDraft = await this.store.getDraft('skill', oldName);
    if (oldCommitted === null && !oldDraft) return fail('skill_not_found', { name: oldName });
    if (oldCommitted === null) {
      return fail('skill_not_found', { name: oldName, note: 'Only committed skills can be renamed. Write the new name as a new skill instead.' });
    }
    if ((await this.store.readRel(this.store.relSkill(newName))) !== null) return fail('target_exists', { name: newName });
    if (await this.store.getDraft('skill', newName)) return fail('draft_conflict', { note: `A skill draft already exists for ${newName}.` });
    if (await this.store.getDraft('delete', oldName, 'skill')) return fail('draft_conflict', { note: `A delete draft exists for ${oldName}; discard it first.` });
    if (await this.store.getDraft('test', oldName)) return fail('draft_conflict', { note: `A test draft exists for ${oldName}; rename it or discard it before renaming the skill.` });
    const otherRenames = await this.store.listDraftKind('rename');
    for (const r of otherRenames) {
      if (r.name === oldName) continue;
      if (r.new_name === newName) return fail('draft_conflict', { note: `${r.name} is already being renamed to ${newName}.` });
      if (r.name === newName) return fail('draft_conflict', { note: `${newName} is the source of another pending rename.` });
    }
    const curatorErr = await this.curatorUsageError(args.role, 'rename', oldName);
    if (curatorErr) return curatorErr;
    const existing = await this.store.getDraft('rename', oldName);
    const now = new Date().toISOString();
    const draft: DraftRecord = {
      kind: 'rename',
      name: oldName,
      new_name: newName,
      base_commit: await this.store.head(),
      created_at: existing?.created_at ?? now,
      updated_at: now,
    };
    await this.store.putDraft(draft);
    return ok({
      rename: { from: oldName, to: newName },
      note: 'Rename is staged. skills_commit moves the skill and test, leaves a forwarding alias, and tags the previous version.',
    });
  }

  async deleteDraft(args: { name: string; kind?: DeleteKind; role: AgentRole }): Promise<Result> {
    const kind = args.kind ?? 'skill';
    if (!['skill', 'lib', 'test'].includes(kind)) return fail('invalid_kind', { allowed: ['skill', 'lib', 'test'] });
    const name = args.name.trim().toLowerCase();
    if (!SKILL_NAME_PATTERN.test(name)) return fail('invalid_name', { name });
    if (kind === 'skill') {
      const committed = await this.store.readRel(this.store.relSkill(name));
      const draft = await this.store.getDraft('skill', name);
      if (committed === null && !draft) return fail('skill_not_found', { name });
      if (await this.store.getDraft('rename', name)) return fail('draft_conflict', { note: `A rename draft exists for ${name}; discard it first.` });
      if (await this.store.getDraft('test', name)) return fail('draft_conflict', { note: `A test draft exists for ${name}; discard it first.` });
    } else if (kind === 'lib') {
      if ((await this.store.readRel(this.store.relLib(name))) === null) return fail('lib_not_found', { name });
      if (await this.store.getDraft('lib', name)) return fail('draft_conflict', { note: `A lib draft exists for ${name}; discard it first.` });
    } else {
      if ((await this.store.readRel(this.store.relTest(name))) === null) return fail('test_not_found', { name });
      if (await this.store.getDraft('test', name)) return fail('draft_conflict', { note: `A test draft exists for ${name}; discard it first.` });
    }
    const curatorErr = await this.curatorUsageError(args.role, kind, name);
    if (curatorErr) return curatorErr;
    const existing = await this.store.getDraft('delete', name, kind);
    const now = new Date().toISOString();
    await this.store.putDraft({
      kind: 'delete',
      name,
      target_kind: kind,
      base_commit: await this.store.head(),
      created_at: existing?.created_at ?? now,
      updated_at: now,
    });
    return ok({ delete: { kind, name }, note: 'Delete staged. Commit to apply; git keeps the previous version recoverable.' });
  }

  async discardDrafts(args: { name?: string; kind?: DraftKind; all?: boolean }): Promise<Result> {
    const all = await this.store.listAllDrafts();
    const removed: Array<{ kind: DraftKind; name: string; target_kind?: string }> = [];
    if (args.all === true) {
      await this.store.clearDrafts();
      return ok({ discarded: all.map((d) => ({ kind: d.kind, name: d.name, ...(d.target_kind ? { target_kind: d.target_kind } : {}) })) });
    }
    const name = args.name?.trim().toLowerCase();
    const kinds: DraftKind[] = args.kind ? [args.kind] : ['skill', 'lib', 'test', 'rename', 'delete'];
    for (const draft of all) {
      if (!kinds.includes(draft.kind)) continue;
      if (name && draft.name !== name) continue;
      await this.store.removeDraft(draft.kind, draft.name, draft.target_kind);
      removed.push({ kind: draft.kind, name: draft.name, ...(draft.target_kind ? { target_kind: draft.target_kind } : {}) });
    }
    return ok({ discarded: removed });
  }

  async listDraftsResult(): Promise<Array<Record<string, unknown>>> {
    return (await this.store.listAllDrafts()).map((d) => ({
      kind: d.kind,
      name: d.name,
      ...(d.target_kind ? { target_kind: d.target_kind } : {}),
      ...(d.new_name ? { new_name: d.new_name } : {}),
      updated_at: d.updated_at,
    }));
  }

  // ---------- Testing drafts ----------

  private async collectContentOverrides(): Promise<Map<string, string>> {
    const overrides = new Map<string, string>();
    for (const kind of ['skill', 'lib', 'test'] as const) {
      for (const draft of await this.store.listDraftKind(kind)) {
        if (typeof draft.code === 'string') overrides.set(`library/${this.relFor(kind, draft.name)}`, draft.code);
      }
    }
    return overrides;
  }

  async testSkill(name: string): Promise<Result> {
    const resolved = await this.resolveExistingSkillName(name);
    const overrides = await this.collectContentOverrides();
    const skillId = `library/skills/${resolved}.js`;
    const testId = `library/tests/${resolved}.test.js`;
    const skillSource = overrides.get(skillId) ?? (await this.store.readRel(this.store.relSkill(resolved)));
    if (skillSource === null) return fail('skill_not_found', { name: resolved });
    const testSource = overrides.get(testId) ?? (await this.store.readRel(this.store.relTest(resolved)));
    const issues: Array<Record<string, unknown>> = [];
    const skillGate = runStaticGate(skillSource, { kind: 'skill', name: resolved });
    if (!skillGate.ok) issues.push({ kind: 'skill', name: resolved, issues: skillGate.issues });
    if (testSource === null) {
      return fail('missing_test', { name: resolved, static_check: 'passed', note: `Write tests/${resolved}.test.js with skills_write type=test before committing.` });
    }
    const testGate = runStaticGate(testSource, { kind: 'test', name: resolved });
    const testIssues = [...testGate.issues];
    const targetIssue = this.testTargetIssue(resolved, testSource);
    if (targetIssue) testIssues.push(targetIssue);
    if (testIssues.length > 0) issues.push({ kind: 'test', name: resolved, issues: testIssues });
    if (issues.length > 0) return fail('static_gate_failed', { kind: 'skill', name: resolved, failures: issues, static_check: 'failed' });
    const result = await this.testRunner.run(resolved, { overrides, aliases: await this.store.aliases.load() });
    return result.ok
      ? ok({ name: resolved, static_check: 'passed', tests: result, sandbox_test: 'passed' })
      : fail('tests_failed', { name: resolved, static_check: 'passed', tests: result });
  }

  // ---------- Rollout state ----------

  private rolloutsFile(): string {
    return path.join(this.store.stateDir, 'rollouts.json');
  }

  private async loadRollouts(): Promise<RolloutMap> {
    return readJson<RolloutMap>(this.rolloutsFile(), {});
  }

  private async saveRollouts(rollouts: RolloutMap): Promise<void> {
    await writeJsonAtomic(this.rolloutsFile(), rollouts);
  }

  // ---------- Commit ----------

  async commit(args: { message: string; role: AgentRole }): Promise<Result> {
    const message = args.message.trim();
    if (!message) return fail('invalid_message', { note: 'Commit message is required.' });
    if (message.length > 240) return fail('invalid_message', { note: 'Commit message is longer than 240 characters.' });
    const budgetErr = this.curatorBudgetError(args.role);
    if (budgetErr) return budgetErr;

    const [skillDrafts, libDrafts, testDrafts, renameDrafts, deleteDrafts] = await Promise.all([
      this.store.listDraftKind('skill'),
      this.store.listDraftKind('lib'),
      this.store.listDraftKind('test'),
      this.store.listDraftKind('rename'),
      this.store.listDraftKind('delete'),
    ]);
    const allDrafts: DraftRecord[] = [...skillDrafts, ...libDrafts, ...testDrafts, ...renameDrafts, ...deleteDrafts];
    if (allDrafts.length === 0) return fail('nothing_to_commit', { drafts: [] });

    const head = await this.store.head();
    const now = new Date();
    const nowIso = now.toISOString();
    const skillDraftMap = new Map(skillDrafts.map((d) => [d.name, d]));
    const libDraftMap = new Map(libDrafts.map((d) => [d.name, d]));
    const testDraftMap = new Map(testDrafts.map((d) => [d.name, d]));
    const renameDraftMap = new Map(renameDrafts.map((d) => [d.name, d]));
    const deleteMap = new Map(deleteDrafts.map((d) => [`${d.target_kind ?? 'skill'}:${d.name}`, d]));

    const staticFailures: Array<Record<string, unknown>> = [];
    for (const d of [...skillDrafts, ...libDrafts, ...testDrafts]) {
      const kind = d.kind as ContentKind;
      const code = d.code ?? '';
      const gate = runStaticGate(code, { kind, name: d.name });
      const issues = [...gate.issues];
      if (kind === 'test') {
        const issue = this.testTargetIssue(d.name, code);
        if (issue) issues.push(issue);
      }
      if (kind === 'skill') {
        const committed = await this.store.readRel(this.store.relSkill(d.name));
        if (committed !== null) {
          const removalErr = await this.deadCodeRemovalCheck(d.name, committed, code);
          if (removalErr) staticFailures.push({ kind, name: d.name, issues: [{ code: String(removalErr.reason), message: String(removalErr.note ?? removalErr.reason), removed_functions: removalErr.removed_functions }] });
        }
      }
      const curatorErr = await this.curatorUsageError(args.role, kind, d.name);
      if (curatorErr) issues.push({ code: String(curatorErr.reason), message: 'Curator requires real usage data for this target.' });
      if (issues.length > 0) staticFailures.push({ kind, name: d.name, issues });
    }
    if (staticFailures.length > 0) return fail('static_gate_failed', { failures: staticFailures });

    const renamedOld = new Set<string>();
    const renamedNew = new Set<string>();
    for (const r of renameDrafts) {
      const oldName = r.name;
      const newName = r.new_name ?? '';
      const problems: Record<string, unknown> = {};
      if (!SKILL_NAME_PATTERN.test(newName)) problems.new_name = 'invalid';
      if (oldName === newName) problems.same_name = true;
      if (renamedOld.has(oldName)) problems.duplicate_old = true;
      if (renamedNew.has(newName)) problems.duplicate_new = true;
      if ((await this.store.readRel(this.store.relSkill(oldName))) === null) problems.old_missing = true;
      if ((await this.store.readRel(this.store.relSkill(newName))) !== null) problems.target_exists = true;
      if (skillDraftMap.has(newName)) problems.draft_for_new_name = true;
      if (deleteMap.has(`skill:${oldName}`)) problems.delete_conflict = true;
      if (testDraftMap.has(oldName)) problems.test_draft_for_old_name = true;
      const curatorErr = await this.curatorUsageError(args.role, 'rename', oldName);
      if (curatorErr) problems.curator = 'usage data required';
      if (Object.keys(problems).length > 0) return fail('draft_conflict', { rename: { from: oldName, to: newName }, problems });
      renamedOld.add(oldName);
      renamedNew.add(newName);
    }

    for (const d of deleteDrafts) {
      const kind = (d.target_kind ?? 'skill') as DeleteKind;
      const name = d.name;
      if (kind === 'skill') {
        const committed = await this.store.readRel(this.store.relSkill(name));
        const draft = skillDraftMap.get(name);
        if (committed === null && !draft) return fail('skill_not_found', { name });
        if (renameDraftMap.has(name) || renamedNew.has(name)) return fail('draft_conflict', { delete: name, note: 'Cannot delete and rename the same skill in one commit.' });
        if (testDraftMap.has(name)) return fail('draft_conflict', { delete: name, note: 'Discard or commit the test draft separately.' });
        if (deleteMap.has(`test:${name}`)) return fail('draft_conflict', { delete: name, note: 'Both skill and test delete drafts exist; keep only the skill delete.' });
      } else if (kind === 'lib') {
        if ((await this.store.readRel(this.store.relLib(name))) === null) return fail('lib_not_found', { name });
        if (libDraftMap.has(name)) return fail('draft_conflict', { delete: `lib:${name}`, note: 'Discard the lib draft before deleting the lib.' });
      } else {
        if ((await this.store.readRel(this.store.relTest(name))) === null) return fail('test_not_found', { name });
        if (testDraftMap.has(name)) return fail('draft_conflict', { delete: `test:${name}`, note: 'Discard the test draft before deleting the test.' });
      }
      const curatorErr = await this.curatorUsageError(args.role, kind, name);
      if (curatorErr) return curatorErr;
    }

    // ---------- Build the final overlay in memory ----------
    const finalFiles = new Map<string, string | null>();
    const getFinal = async (rel: string): Promise<string | null> => {
      if (finalFiles.has(rel)) return finalFiles.get(rel) ?? null;
      return this.store.readRel(rel);
    };
    const affectedSkills = new Set<string>();
    const changedSkillFiles = new Map<string, { old: string | null; next: string | null }>();
    const previousSkillVersions = new Map<string, string>();
    const changedLibs = new Set<string>();
    const renameResults: Array<{ from: string; to: string }> = [];
    const deletedSkills: string[] = [];
    const rolloutCandidates = new Set<string>();
    const previousTagSkills = new Set<string>();
    const movedOldSkills = new Set<string>();
    const deleteSkillNames = new Set(deleteDrafts.filter((d) => (d.target_kind ?? 'skill') === 'skill').map((d) => d.name));

    // Deletes first.
    for (const d of deleteDrafts) {
      const kind = (d.target_kind ?? 'skill') as DeleteKind;
      if (kind === 'skill') {
        finalFiles.set(this.store.relSkill(d.name), null);
        finalFiles.set(this.store.relTest(d.name), null);
        deletedSkills.push(d.name);
        previousTagSkills.add(d.name);
      } else if (kind === 'lib') {
        finalFiles.set(this.store.relLib(d.name), null);
        changedLibs.add(d.name);
      } else {
        finalFiles.set(this.store.relTest(d.name), null);
      }
    }

    // Renames: carry any skill draft for the old name; move and retarget its test.
    for (const r of renameDrafts) {
      const oldName = r.name;
      const newName = r.new_name as string;
      const oldCommitted = await this.store.readRel(this.store.relSkill(oldName));
      const source = skillDraftMap.get(oldName)?.code ?? oldCommitted;
      if (source === null || source === undefined) return fail('skill_not_found', { name: oldName });
      const oldTest = await this.store.readRel(this.store.relTest(oldName));
      finalFiles.set(this.store.relSkill(oldName), null);
      finalFiles.set(this.store.relTest(oldName), null);
      finalFiles.set(this.store.relSkill(newName), source);
      if (oldTest !== null) {
        const retargeted = oldTest.replace(new RegExp(`(@test-for\\s+)${escapeRegex(oldName)}\\b`), `$1${newName}`);
        const issues = [...runStaticGate(retargeted, { kind: 'test', name: newName }).issues];
        const issue = this.testTargetIssue(newName, retargeted);
        if (issue) issues.push(issue);
        if (issues.length > 0) return fail('static_gate_failed', { test: newName, issues });
        finalFiles.set(this.store.relTest(newName), retargeted);
      }
      movedOldSkills.add(oldName);
      affectedSkills.add(newName);
      changedSkillFiles.set(newName, { old: null, next: source });
      renameResults.push({ from: oldName, to: newName });
      previousTagSkills.add(oldName);
    }

    // Content drafts.
    for (const d of skillDrafts) {
      if (movedOldSkills.has(d.name) || deleteSkillNames.has(d.name)) continue;
      const committed = await this.store.readRel(this.store.relSkill(d.name));
      const code = d.code ?? '';
      finalFiles.set(this.store.relSkill(d.name), code);
      affectedSkills.add(d.name);
      if (committed !== code) {
        changedSkillFiles.set(d.name, { old: committed, next: code });
        if (committed !== null) {
          rolloutCandidates.add(d.name);
          previousTagSkills.add(d.name);
          previousSkillVersions.set(d.name, await this.skillVersion(d.name));
        }
      }
    }
    for (const d of libDrafts) {
      if (deleteMap.has(`lib:${d.name}`)) continue;
      finalFiles.set(this.store.relLib(d.name), d.code ?? '');
      changedLibs.add(d.name);
    }
    for (const d of testDrafts) {
      finalFiles.set(this.store.relTest(d.name), d.code ?? '');
      affectedSkills.add(d.name);
    }
    for (const d of testDrafts) {
      if ((await getFinal(this.store.relSkill(d.name))) === null) return fail('skill_not_found', { name: d.name, note: 'A test draft targets a skill that does not exist in the final state.' });
    }

    // Aliases: deletes drop forwarding chains into removed skills; renames add old -> new.
    const aliasBefore = (await this.store.readRel('aliases.json')) ?? '{}\n';
    const plannedAliases: AliasMap = { ...(await this.store.aliases.load()) };
    for (const name of deletedSkills) {
      delete plannedAliases[name];
      for (const from of Object.keys(plannedAliases)) {
        const res = resolveAlias(plannedAliases, from, now);
        if (res.resolved === name) delete plannedAliases[from];
      }
    }
    for (const r of renameResults) {
      delete plannedAliases[r.to];
      plannedAliases[r.from] = makeAliasEntry(r.from, r.to, this.config.library.alias_ttl_days, now);
      const res = resolveAlias(plannedAliases, r.from, now);
      if (res.cycle || res.resolved !== r.to) {
        return fail('alias_cycle', { from: r.from, to: r.to });
      }
    }
    const aliasAfter = `${JSON.stringify(plannedAliases, null, 2)}\n`;
    let aliasesUpdated = false;
    if (aliasAfter !== aliasBefore) {
      finalFiles.set('aliases.json', aliasAfter);
      aliasesUpdated = true;
    }

    // Final skill set and required tests.
    const committedSkills = await this.store.listCommitted('skills');
    const candidateSkillNames = new Set<string>([
      ...committedSkills,
      ...skillDrafts.map((d) => d.name),
      ...renameResults.map((r) => r.to),
    ]);
    const finalSkillNames: string[] = [];
    for (const name of [...candidateSkillNames].sort()) {
      if ((await getFinal(this.store.relSkill(name))) !== null) finalSkillNames.push(name);
    }
    const missingTests: Array<{ skill: string; reason: string }> = [];
    for (const skill of affectedSkills) {
      if ((await getFinal(this.store.relTest(skill))) === null) {
        missingTests.push({ skill, reason: `missing tests/${skill}.test.js` });
      }
    }
    if (missingTests.length > 0) {
      return fail('missing_test', {
        failures: missingTests,
        note: 'Every new or changed skill needs a mocked test in library/tests before commit. Use skills_write with type="test".',
      });
    }
    const testsToRun = new Set<string>(affectedSkills);
    if (changedLibs.size > 0) {
      for (const skill of finalSkillNames) {
        if ((await getFinal(this.store.relTest(skill))) !== null) testsToRun.add(skill);
      }
    }

    // Changed paths.
    const changedPaths: string[] = [];
    const finalContents = new Map<string, string | null>();
    for (const [rel, content] of finalFiles) {
      const before = await this.store.readRel(rel);
      if ((before ?? null) !== content) {
        changedPaths.push(rel);
        finalContents.set(rel, content);
      }
    }
    if (changedPaths.length === 0) return fail('nothing_to_commit', { note: 'Drafts match the committed library.' });
    changedPaths.sort();

    // ---------- Sandbox tests against final overlays ----------
    const moduleOverrides = new Map<string, string>();
    for (const [rel, content] of finalFiles) {
      if (content !== null && /^(skills|lib|tests)\//.test(rel)) moduleOverrides.set(`library/${rel}`, content);
    }
    const testResults: Array<{ skill: string; result: TestRunResult }> = [];
    const testFailures: Array<{ skill: string; tests: TestRunResult }> = [];
    for (const skill of [...testsToRun].sort()) {
      const result = await this.testRunner.run(skill, { overrides: moduleOverrides, aliases: plannedAliases });
      testResults.push({ skill, result });
      if (!result.ok) testFailures.push({ skill, tests: result });
    }
    if (testFailures.length > 0) {
      return fail('tests_failed', {
        failures: testFailures,
        tests_run: testResults.map((t) => ({ skill: t.skill, ok: t.result.ok, duration_ms: t.result.duration_ms, status: t.result.status })),
        note: 'No files were committed. Fix the drafts and run skills_test or skills_commit again.',
      });
    }

    // ---------- Apply to disk, commit, and restore on any failure ----------
    const backups = new Map<string, string | null>();
    for (const rel of changedPaths) backups.set(rel, await this.store.readRel(rel));
    let commitHash: string;
    try {
      for (const rel of changedPaths) {
        const content = finalContents.get(rel) ?? null;
        if (content === null) await this.store.removeRel(rel);
        else await this.store.writeRel(rel, content);
      }
      commitHash = await this.store.commitPaths(changedPaths, message);
    } catch (error) {
      for (const [rel, content] of backups) {
        try {
          if (content === null) await this.store.removeRel(rel);
          else await this.store.writeRel(rel, content);
        } catch {
          // best effort restore
        }
      }
      const msg = errorMessage(error);
      return fail(/nothing_to_commit/.test(msg) ? 'nothing_to_commit' : 'commit_failed', { detail: msg });
    }

    // Clear drafts that were committed.
    for (const d of allDrafts) {
      await this.store.removeDraft(d.kind, d.name, d.target_kind);
    }

    // Tag previous versions (prev commit for each skill whose file changed/moved/was deleted).
    const tags: Array<{ skill: string; tag: string; commit: string }> = [];
    for (const skill of previousTagSkills) {
      try {
        const tag = await this.store.tagPrevious(skill, head, now);
        tags.push({ skill, tag, commit: head });
      } catch (error) {
        logger.warn('Failed to tag previous skill version', { skill, error: errorMessage(error) });
      }
    }

    // Arm auto-rollback baselines for same-name content updates.
    const rollouts = await this.loadRollouts();
    for (const deleted of deletedSkills) delete rollouts[deleted];
    for (const r of renameResults) {
      delete rollouts[r.from];
      rollouts[r.to] = {
        skill: r.to,
        version: commitHash,
        previous_version: head,
        previous_commit: head,
        previous_stats: null,
        eligible: false,
        runs: 0,
        successes: 0,
        durations: [],
        failure_reasons: [],
        done: true,
        rolled_back: false,
        created_at: nowIso,
        note: 'rename: auto-rollback not armed',
      };
    }
    const armedRollouts: Array<{ skill: string; baseline: RolloutRecord['previous_stats'] }> = [];
    for (const skill of rolloutCandidates) {
      const previousVersion = previousSkillVersions.get(skill) ?? head;
      const previous = this.traces.getVersionStats(skill, previousVersion);
      const eligible = Boolean(previous && previous.runs > 0);
      const record: RolloutRecord = {
        skill,
        version: commitHash,
        previous_version: previousVersion,
        previous_commit: head,
        previous_stats: previous,
        eligible,
        runs: 0,
        successes: 0,
        durations: [],
        failure_reasons: [],
        done: false,
        rolled_back: false,
        created_at: nowIso,
      };
      rollouts[skill] = record;
      if (eligible) armedRollouts.push({ skill, baseline: previous });
    }
    await this.saveRollouts(rollouts);
    if (args.role === 'curator') this.curatorBudgetUsed += 1;

    return ok({
      commit: commitHash,
      message,
      files_changed: changedPaths,
      skills_changed: [...new Set([...changedSkillFiles.keys(), ...renameResults.map((r) => r.to)])].sort(),
      renames: renameResults,
      deletes: deletedSkills,
      aliases_updated: aliasesUpdated,
      tests_run: testResults.map((t) => ({ skill: t.skill, ok: t.result.ok, duration_ms: t.result.duration_ms, coverage_functions: t.result.coverage.length })),
      tags,
      rollouts_armed: armedRollouts,
      curator_budget_used: args.role === 'curator' ? this.curatorBudgetUsed : undefined,
      curator_budget_limit: args.role === 'curator' ? this.config.library.curator_change_budget : undefined,
    });
  }

  // ---------- History / rollback ----------

  async history(name: string, limit = 20): Promise<Result> {
    const resolved = await this.resolveExistingSkillName(name);
    const history = await this.store.history(this.store.relSkill(resolved), limit);
    const current = await this.skillVersion(resolved);
    return ok({
      requested_name: name,
      skill: resolved,
      current_version: current,
      history: history.map((entry) => ({ ...entry, short_hash: entry.hash.slice(0, 12), current: entry.hash === current })),
    });
  }

  private async findOldTestAtCommit(name: string, commit: string, aliases: AliasMap): Promise<string | null> {
    const direct = await this.store.showAt(commit, this.store.relTest(name));
    if (direct !== null) return direct;
    for (const from of Object.keys(aliases)) {
      const res = resolveAlias(aliases, from);
      if (res.resolved === name) {
        const found = await this.store.showAt(commit, this.store.relTest(from));
        if (found !== null) return found;
      }
    }
    return null;
  }

  private async findOldSourceAtCommit(name: string, commit: string, aliases: AliasMap): Promise<string | null> {
    const direct = await this.store.showAt(commit, this.store.relSkill(name));
    if (direct !== null) return direct;
    for (const from of Object.keys(aliases)) {
      const res = resolveAlias(aliases, from);
      if (res.resolved === name) {
        const found = await this.store.showAt(commit, this.store.relSkill(from));
        if (found !== null) return found;
      }
    }
    return null;
  }

  private async applyRollback(args: {
    name: string;
    commit: string;
    message: string;
    role?: AgentRole;
    auto?: boolean;
  }): Promise<Result> {
    const name = args.name;
    const aliases = await this.store.aliases.load();
    const source = await this.findOldSourceAtCommit(name, args.commit, aliases);
    if (source === null) return fail('version_not_found', { name, version: args.commit });
    let testSource = await this.findOldTestAtCommit(name, args.commit, aliases);
    if (testSource === null) testSource = await this.store.readRel(this.store.relTest(name));
    if (testSource === null) return fail('missing_test', { name, note: 'No test exists at the target version or in the current library.' });
    const skillGate = runStaticGate(source, { kind: 'skill', name });
    const testGate = runStaticGate(testSource, { kind: 'test', name });
    const testIssues = [...testGate.issues];
    const targetIssue = this.testTargetIssue(name, testSource);
    if (targetIssue) testIssues.push(targetIssue);
    if (!skillGate.ok || testIssues.length > 0) {
      return fail('static_gate_failed', {
        failures: [
          ...(!skillGate.ok ? [{ kind: 'skill', name, issues: skillGate.issues }] : []),
          ...(testIssues.length > 0 ? [{ kind: 'test', name, issues: testIssues }] : []),
        ],
      });
    }
    const overrides = new Map<string, string>([
      [`library/skills/${name}.js`, source],
      [`library/tests/${name}.test.js`, testSource],
    ]);
    const testResult = await this.testRunner.run(name, { overrides, aliases });
    if (!testResult.ok) return fail('tests_failed', { name, version: args.commit, tests: testResult });

    const changedPaths: string[] = [];
    const finalContents = new Map<string, string | null>();
    for (const [rel, content] of [
      [this.store.relSkill(name), source],
      [this.store.relTest(name), testSource],
    ] as Array<[string, string]>) {
      const before = await this.store.readRel(rel);
      if (before !== content) {
        changedPaths.push(rel);
        finalContents.set(rel, content);
      }
    }
    if (changedPaths.length === 0) return fail('nothing_to_commit', { note: 'Target version matches the current files.' });
    changedPaths.sort();
    const oldHead = await this.store.head();
    const backups = new Map<string, string | null>();
    for (const rel of changedPaths) backups.set(rel, await this.store.readRel(rel));
    let commitHash: string;
    try {
      for (const rel of changedPaths) {
        const content = finalContents.get(rel);
        if (content === null || content === undefined) await this.store.removeRel(rel);
        else await this.store.writeRel(rel, content);
      }
      commitHash = await this.store.commitPaths(changedPaths, args.message);
    } catch (error) {
      for (const [rel, content] of backups) {
        try {
          if (content === null) await this.store.removeRel(rel);
          else await this.store.writeRel(rel, content);
        } catch {
          // best effort
        }
      }
      const msg = errorMessage(error);
      return fail(/nothing_to_commit/.test(msg) ? 'nothing_to_commit' : 'commit_failed', { detail: msg });
    }
    let tag: string | null = null;
    try {
      tag = await this.store.tagPrevious(name, oldHead);
    } catch (error) {
      logger.warn('Failed to tag previous version during rollback', errorMessage(error));
    }
    const rollouts = await this.loadRollouts();
    delete rollouts[name];
    await this.saveRollouts(rollouts);
    if (args.role === 'curator') this.curatorBudgetUsed += 1;
    return ok({
      skill: name,
      restored_from: args.commit,
      commit: commitHash,
      message: args.message,
      files_changed: changedPaths,
      tests: testResult,
      tag,
      auto: Boolean(args.auto),
    });
  }

  async rollback(args: { name: string; version?: string; role: AgentRole }): Promise<Result> {
    const resolved = await this.resolveExistingSkillName(args.name);
    if ((await this.store.readRel(this.store.relSkill(resolved))) === null) return fail('skill_not_found', { name: resolved });
    const curatorErr = await this.curatorUsageError(args.role, 'skill', resolved);
    if (curatorErr) return curatorErr;
    const budgetErr = this.curatorBudgetError(args.role);
    if (budgetErr) return budgetErr;
    const history = await this.store.history(this.store.relSkill(resolved), 100);
    let target: { hash: string } | undefined;
    if (args.version) {
      const wanted = args.version.trim();
      if (wanted.length < 4) return fail('version_not_found', { version: wanted, note: 'Use at least 4 characters of a commit hash from skills_history.' });
      target = history.find((entry) => entry.hash === wanted || entry.hash.startsWith(wanted));
      if (!target) return fail('version_not_found', { version: wanted, note: 'Version is not in this skill\'s commit history.' });
    } else {
      target = history[1];
      if (!target) return fail('no_previous_version', { name: resolved, note: 'This skill has only one committed version.' });
    }
    return this.applyRollback({
      name: resolved,
      commit: target.hash,
      message: `Rollback ${resolved} to ${target.hash.slice(0, 12)}`,
      role: args.role,
    });
  }

  /**
   * Called by the job manager after each real skill run is recorded. Once the
   * first N runs of a freshly committed version are in, compare with the
   * previous version's baseline and auto-rollback on clear regression.
   */
  async noteRealRun(run: { skill: string; version: string; ok: boolean; duration_ms: number; failure_reason: string | null; status: string }): Promise<Record<string, unknown> | null> {
    if (!this.config.library.auto_rollback.enabled) return null;
    const rollouts = await this.loadRollouts();
    const record = rollouts[run.skill];
    if (!record || !record.eligible || record.done || record.rolled_back || record.version !== run.version) return null;
    record.runs += 1;
    if (run.ok) record.successes += 1;
    record.durations.push(run.duration_ms);
    if (!run.ok) record.failure_reasons.push(run.failure_reason ?? run.status);
    const threshold = this.config.library.auto_rollback.runs;
    if (record.runs < threshold) {
      rollouts[run.skill] = record;
      await this.saveRollouts(rollouts);
      return null;
    }
    const baseline = record.previous_stats;
    const newSuccessRate = record.runs > 0 ? record.successes / record.runs : 0;
    const avgDuration = record.durations.length > 0 ? record.durations.reduce((a, b) => a + b, 0) / record.durations.length : 0;
    const successDrop = baseline ? baseline.success_rate - newSuccessRate : 0;
    const successRegressed = Boolean(baseline && baseline.runs > 0 && record.failure_reasons.length > 0 && successDrop >= 0.3 - 1e-9);
    const durationRegressed = Boolean(baseline && baseline.avg_duration_ms >= 300 && record.successes > 0 && avgDuration >= baseline.avg_duration_ms * 2);
    const observed = {
      runs: record.runs,
      successes: record.successes,
      success_rate: Math.round(newSuccessRate * 1000) / 1000,
      avg_duration_ms: Math.round(avgDuration),
      failure_reasons: record.failure_reasons,
    };
    if (!successRegressed && !durationRegressed) {
      record.done = true;
      rollouts[run.skill] = record;
      await this.saveRollouts(rollouts);
      return { rolled_back: false, skill: run.skill, version: run.version, baseline, observed };
    }
    const reason = successRegressed ? 'success_rate_regression' : 'duration_regression';
    const rollbackResult = await this.applyRollback({
      name: run.skill,
      commit: record.previous_commit,
      message: `Auto-rollback ${run.skill} after ${record.runs} real runs (${reason})`,
      auto: true,
    });
    if (!rollbackResult.ok) {
      const after = await this.loadRollouts();
      const rec = after[run.skill];
      if (rec) {
        rec.done = true;
        rec.auto_rollback_error = String(rollbackResult.reason ?? 'rollback_failed');
        after[run.skill] = rec;
        await this.saveRollouts(after);
      }
      return { rolled_back: false, skill: run.skill, version: run.version, baseline, observed, error: rollbackResult.reason ?? 'rollback_failed' };
    }
    const event = {
      skill: run.skill,
      from_version: run.version,
      restored_from: record.previous_commit,
      rollback_commit: rollbackResult.commit,
      reason,
      baseline,
      observed,
      message: `Regression in the first ${record.runs} real runs after commit ${run.version.slice(0, 12)}. Restored previous version in commit ${String(rollbackResult.commit).slice(0, 12)}.`,
    };
    this.events.emit('skill_auto_rolled_back', event);
    return { rolled_back: true, ...event, rollback: rollbackResult };
  }
}
