import { extractFunctions } from './instrumentation.js';
import type { LibraryStore } from './repo.js';
import { parseLibDoc, parseSkillDoc } from './skillDocs.js';
import type { TraceLog } from '../runtime/traceLog.js';

export interface SkillSummary {
  name: string;
  description: string;
  doc_valid: boolean;
  params: Record<string, unknown>;
  uses: string[];
  interrupts: string[];
  functions: number;
  version: string;
  runs: number;
  success_rate: number;
  avg_duration_ms: number;
  last_run_at: string | null;
  has_draft: boolean;
  has_uncommitted_only: boolean;
  test_exists: boolean;
  aliases: string[];
}

export interface CatalogDeps {
  store: LibraryStore;
  traces: TraceLog;
}

/**
 * Read-only view of the committed library plus drafts, used by skills_list,
 * skills_read, skills_search and maintenance analysis.
 */
export class SkillCatalog {
  constructor(private readonly deps: CatalogDeps) {}

  private async resolveName(name: string): Promise<{ resolved: string; aliasedFrom?: string }> {
    const clean = name.trim().toLowerCase();
    const committed = await this.deps.store.readRel(this.deps.store.relSkill(clean));
    const draft = await this.deps.store.getDraft('skill', clean);
    if (committed !== null || draft) return { resolved: clean };
    const res = await this.deps.store.aliases.resolve(clean);
    if (!res.expired && !res.cycle && res.resolved !== clean) {
      const target = await this.deps.store.readRel(this.deps.store.relSkill(res.resolved));
      const targetDraft = await this.deps.store.getDraft('skill', res.resolved);
      if (target !== null || targetDraft) return { resolved: res.resolved, aliasedFrom: clean };
    }
    return { resolved: clean };
  }

  private async skillVersion(name: string): Promise<string> {
    try {
      const raw = await this.deps.store.git.raw(['log', '-1', '--format=%H', '--', this.deps.store.relSkill(name)]);
      return raw.trim() || 'uncommitted';
    } catch {
      return 'uncommitted';
    }
  }

  async read(name: string, draft = false): Promise<Record<string, unknown>> {
    const clean = name.trim().toLowerCase();
    if (!/^[a-z][a-z0-9_-]{1,39}$/.test(clean)) return { ok: false, reason: 'invalid_name' };
    const { resolved, aliasedFrom } = await this.resolveName(clean);
    const committed = await this.deps.store.readRel(this.deps.store.relSkill(resolved));
    const draftRecord = await this.deps.store.getDraft('skill', resolved);
    if (committed === null && !draftRecord) return { ok: false, reason: 'skill_not_found', name: clean };
    const source = draft && draftRecord?.code !== undefined ? draftRecord.code : (committed ?? draftRecord?.code ?? '');
    const doc = parseSkillDoc(source, resolved);
    const testCommitted = (await this.deps.store.readRel(this.deps.store.relTest(resolved))) !== null;
    const testDraft = Boolean(await this.deps.store.getDraft('test', resolved));
    const stats = this.deps.traces.getSkillStats(resolved)[0] ?? null;
    const aliases = (await this.deps.store.aliases.list()).filter((a) => {
      const res = a.to;
      return res === resolved || a.from === resolved;
    });
    return {
      ok: true,
      name: resolved,
      ...(aliasedFrom ? { requested_name: clean, aliased_from: aliasedFrom } : {}),
      source_kind: draft && draftRecord?.code !== undefined ? 'draft' : 'committed',
      source,
      doc: doc.ok ? doc.doc : null,
      doc_errors: doc.ok ? [] : doc.errors,
      functions: extractFunctions(source, `library/skills/${resolved}.js`).map((f) => ({ name: f.name, line: f.startLine })),
      committed_exists: committed !== null,
      draft_exists: Boolean(draftRecord),
      draft_updated_at: draftRecord?.updated_at ?? null,
      draft_differs_from_committed: Boolean(draftRecord && committed !== null && draftRecord.code !== committed),
      test_exists: testCommitted || testDraft,
      test_has_draft: testDraft,
      version: await this.skillVersion(resolved),
      stats,
      aliases,
    };
  }

  async list(): Promise<Record<string, unknown>> {
    const store = this.deps.store;
    const committedSkills = await store.listCommitted('skills');
    const skillDrafts = await store.listDraftKind('skill');
    const testDrafts = await store.listDraftKind('test');
    const libDrafts = await store.listDraftKind('lib');
    const names = [...new Set([...committedSkills, ...skillDrafts.map((d) => d.name)])].sort();
    const aliasViews = await store.aliases.list();
    const skills: SkillSummary[] = [];
    for (const name of names) {
      const committed = await store.readRel(store.relSkill(name));
      const draft = await store.getDraft('skill', name);
      const source = draft?.code ?? committed ?? '';
      const doc = parseSkillDoc(source, name);
      const stats = this.deps.traces.getSkillStats(name)[0];
      const testExists = (await store.readRel(store.relTest(name))) !== null || testDrafts.some((d) => d.name === name);
      skills.push({
        name,
        description: doc.ok && doc.doc ? doc.doc.desc : '',
        doc_valid: doc.ok,
        params: doc.ok && doc.doc ? doc.doc.params : {},
        uses: doc.ok && doc.doc ? doc.doc.uses : [],
        interrupts: doc.ok && doc.doc ? doc.doc.interrupts.map((i) => i.condition) : [],
        functions: source ? extractFunctions(source, `library/skills/${name}.js`).length : 0,
        version: await this.skillVersion(name),
        runs: stats?.runs ?? 0,
        success_rate: stats?.success_rate ?? 0,
        avg_duration_ms: stats?.avg_duration_ms ?? 0,
        last_run_at: stats?.last_run_at ?? null,
        has_draft: Boolean(draft),
        has_uncommitted_only: committed === null,
        test_exists: testExists,
        aliases: aliasViews.filter((a) => a.active && a.to === name).map((a) => a.from),
      });
    }
    // Library helpers.
    const libNames = [...new Set([...await store.listCommitted('libs'), ...libDrafts.map((d) => d.name)])].sort();
    const libs: Array<{ name: string; description: string; doc_valid: boolean; has_draft: boolean }> = [];
    for (const name of libNames) {
      const source = (await store.getDraft('lib', name))?.code ?? (await store.readRel(store.relLib(name))) ?? '';
      const doc = parseLibDoc(source, name);
      libs.push({ name, description: doc.ok && doc.doc ? doc.doc.desc : '', doc_valid: doc.ok, has_draft: libDrafts.some((d) => d.name === name) });
    }
    const drafts = await store.listAllDrafts();
    return {
      ok: true,
      skills,
      libs,
      aliases: aliasViews,
      drafts: {
        skills: skillDrafts.map((d) => d.name),
        libs: libDrafts.map((d) => d.name),
        tests: testDrafts.map((d) => d.name),
        renames: (await store.listDraftKind('rename')).map((d) => ({ from: d.name, to: d.new_name })),
        deletes: (await store.listDraftKind('delete')).map((d) => ({ kind: d.target_kind ?? 'skill', name: d.name })),
      },
      counts: { skills: skills.length, libs: libs.length, drafts: drafts.length },
      guidance: 'Use skills_read to inspect a skill, skills_run to run one, or skills_write/skills_patch to draft changes.',
    };
  }

  private score(text: string, terms: string[], weight: number): number {
    const lower = text.toLowerCase();
    let score = 0;
    for (const term of terms) {
      if (lower.includes(term)) score += weight;
    }
    return score;
  }

  async search(query: string): Promise<Record<string, unknown>> {
    const q = query.trim().toLowerCase();
    if (!q) return { ok: false, reason: 'empty_query' };
    const terms = q.split(/\s+/).filter(Boolean);
    const store = this.deps.store;
    const names = [...new Set([...(await store.listCommitted('skills')), ...(await store.listDraftKind('skill')).map((d) => d.name)])].sort();
    const aliasViews = await store.aliases.list();
    const results: Array<Record<string, unknown>> = [];
    for (const name of names) {
      const draft = await store.getDraft('skill', name);
      const source = draft?.code ?? (await store.readRel(store.relSkill(name))) ?? '';
      const doc = parseSkillDoc(source, name);
      const desc = doc.ok && doc.doc ? doc.doc.desc : '';
      const uses = doc.ok && doc.doc ? doc.doc.uses.join(' ') : '';
      const interrupts = doc.ok && doc.doc ? doc.doc.interrupts.map((i) => i.condition).join(' ') : '';
      const aliases = aliasViews.filter((a) => a.to === name).map((a) => a.from).join(' ');
      let score = 0;
      score += this.score(name, terms, 6);
      score += this.score(desc, terms, 4);
      score += this.score(uses, terms, 2);
      score += this.score(interrupts, terms, 2);
      score += this.score(aliases, terms, 3);
      score += this.score(source, terms, 1);
      if (score <= 0) continue;
      let snippet = '';
      const lowerSource = source.toLowerCase();
      const firstTerm = terms.find((t) => lowerSource.includes(t));
      if (firstTerm) {
        const idx = lowerSource.indexOf(firstTerm);
        snippet = source.slice(Math.max(0, idx - 50), Math.min(source.length, idx + 110)).replace(/\s+/g, ' ').trim();
      }
      results.push({
        name,
        description: desc,
        score,
        has_draft: Boolean(draft),
        aliases: aliases ? aliases.split(' ') : [],
        ...(snippet ? { snippet } : {}),
      });
    }
    results.sort((a, b) => Number(b.score) - Number(a.score) || String(a.name).localeCompare(String(b.name)));
    const top = results.slice(0, 20);
    return { ok: true, query, count: top.length, results: top };
  }
}

