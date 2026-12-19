import type { AppConfig } from '../../config.js';
import type { TraceLog } from '../../runtime/traceLog.js';
import { resolveAlias } from '../aliases.js';
import { extractFunctions } from '../instrumentation.js';
import type { LibraryStore } from '../repo.js';
import { analyzeDuplicates, fingerprintFile, tokenSimilarity } from './duplicates.js';
import { buildToolSequences, mineNgrams } from './ngram.js';

export interface MaintenanceDeps {
  store: LibraryStore;
  traces: TraceLog;
  config: AppConfig;
}

export interface MaintenanceReport {
  ok: true;
  generated_at: string;
  totals: Record<string, unknown>;
  repeated_sequences: Record<string, unknown>;
  duplicate_code: Record<string, unknown>;
  similar_skills: Array<Record<string, unknown>>;
  zero_coverage_functions: Record<string, unknown>;
  never_called_skills: Record<string, unknown>;
  flaky_skills: Record<string, unknown>;
  expired_aliases: Array<Record<string, unknown>>;
  broken_aliases: Array<Record<string, unknown>>;
  suggestions: string[];
}

async function skillVersion(store: LibraryStore, name: string): Promise<string> {
  try {
    const raw = await store.git.raw(['log', '-1', '--format=%H', '--', store.relSkill(name)]);
    return raw.trim() || 'uncommitted';
  } catch {
    return 'uncommitted';
  }
}

/**
 * Build a read-only maintenance report from real trace data and the committed
 * library. Every finding carries a concrete suggestion for the Curator.
 */
export async function buildMaintenanceReport(deps: MaintenanceDeps): Promise<MaintenanceReport> {
  const { store, traces, config } = deps;
  const analysis = config.library.analysis;
  const suggestions: string[] = [];

  const committedSkills = (await store.listCommitted('skills')).sort();
  const committedLibs = (await store.listCommitted('libs')).sort();
  const skillSources = new Map<string, string>();
  for (const name of committedSkills) {
    skillSources.set(name, (await store.readRel(store.relSkill(name))) ?? '');
  }

  // 1. Repeated tool-call sequences (n-gram mining over normalized traces).
  const rows = traces.getToolSequenceRows();
  const sequences = buildToolSequences(rows);
  const ngrams = mineNgrams(sequences, {
    minLength: analysis.ngram_min_len,
    maxLength: analysis.ngram_max_len,
    minSupport: analysis.min_support,
  });
  const repeated = ngrams.slice(0, 15).map((g) => ({ length: g.length, support: g.support, tokens: g.tokens }));
  for (const item of repeated.slice(0, 5)) {
    suggestions.push(
      `Repeated tool sequence seen ${item.support} times: ${item.tokens.join(' -> ')}. Write or reuse a skill for this workflow (skills_write, then skills_commit).`,
    );
  }

  // 2. Duplicated code across committed skills and lib helpers.
  const files = [
    ...committedSkills.map((name) => ({ file: `skills/${name}.js`, source: skillSources.get(name) ?? '' })),
    ...(await Promise.all(committedLibs.map(async (name) => ({ file: `lib/${name}.js`, source: (await store.readRel(store.relLib(name))) ?? '' })))),
  ];
  const dupReport = analyzeDuplicates(files, analysis.similarity_threshold);
  const duplicateSuggestions: string[] = [];
  for (const pair of dupReport.duplicates.slice(0, 5)) {
    const msg = `Exact duplicate function: ${pair.file_a}:${pair.function_a} (line ${pair.line_a}) and ${pair.file_b}:${pair.function_b} (line ${pair.line_b}). Extract it into library/lib/ and import it from both (or have one skill call the other).`;
    duplicateSuggestions.push(msg);
    suggestions.push(msg);
  }
  for (const pair of dupReport.near_duplicates.slice(0, 5)) {
    const msg = `Near-duplicate functions (similarity ${pair.similarity}): ${pair.file_a}:${pair.function_a} (line ${pair.line_a}) and ${pair.file_b}:${pair.function_b} (line ${pair.line_b}). Compare them and consolidate shared logic.`;
    duplicateSuggestions.push(msg);
    suggestions.push(msg);
  }

  // 3. Near-identical or overlapping skills (whole-file token similarity).
  const skillTokens = new Map<string, string[]>();
  for (const name of committedSkills) {
    const fps = fingerprintFile(`skills/${name}.js`, skillSources.get(name) ?? '');
    skillTokens.set(name, fps.flatMap((f) => f.tokens));
  }
  const similarSkills: Array<Record<string, unknown>> = [];
  for (let i = 0; i < committedSkills.length; i += 1) {
    for (let j = i + 1; j < committedSkills.length; j += 1) {
      const a = committedSkills[i];
      const b = committedSkills[j];
      const sim = tokenSimilarity(skillTokens.get(a) ?? [], skillTokens.get(b) ?? []);
      if (sim >= analysis.similarity_threshold) {
        similarSkills.push({ skill_a: a, skill_b: b, similarity: Math.round(sim * 100) / 100 });
      }
    }
  }
  similarSkills.sort((x, y) => Number(y.similarity) - Number(x.similarity));
  for (const pair of similarSkills.slice(0, 5)) {
    suggestions.push(
      `Skills ${pair.skill_a} and ${pair.skill_b} are near-identical (similarity ${pair.similarity}). Merge the weaker one into the stronger one (skills_rename leaves a forwarding alias), or extract the shared part into library/lib/.`,
    );
  }

  // 4. Zero-coverage functions (only after enough real runs of the current version).
  const minUses = analysis.min_real_uses;
  const zeroCoverageFindings: Array<Record<string, unknown>> = [];
  let coverageChecked = 0;
  for (const name of committedSkills) {
    const version = await skillVersion(store, name);
    const runs = traces.getSkillVersionRunCount(name, version);
    if (runs < minUses) continue;
    coverageChecked += 1;
    const source = skillSources.get(name) ?? '';
    let functions: ReturnType<typeof extractFunctions>;
    try {
      functions = extractFunctions(source, `library/skills/${name}.js`);
    } catch {
      continue;
    }
    const covered = traces.getCoveredFunctionIdsForVersion(name, version);
    const zero = functions.filter((f) => !covered.has(f.id)).map((f) => ({ name: f.name, line: f.startLine }));
    if (zero.length > 0) {
      zeroCoverageFindings.push({ skill: name, version, runs, threshold: minUses, zero_coverage_functions: zero });
      suggestions.push(
        `Skill ${name} has ${runs} real runs on its current version but never executed: ${zero.map((z) => z.name).join(', ')}. Add a mocked test that exercises them or remove the dead code through skills_write/skills_commit (coverage threshold met).`,
      );
    }
  }

  // 5. Never-called skills (only after enough overall real skill runs).
  const totalRealRuns = traces.getTotalSkillRuns();
  const neverCalledFindings: Array<Record<string, unknown>> = [];
  if (totalRealRuns >= minUses) {
    for (const name of committedSkills) {
      const runs = traces.getSkillRunCount(name);
      if (runs === 0) neverCalledFindings.push({ skill: name, runs: 0 });
    }
    if (neverCalledFindings.length > 0) {
      suggestions.push(
        `Never called after ${totalRealRuns} real skill runs: ${neverCalledFindings.map((f) => f.skill).join(', ')}. Try them via skills_run or delete with skills_delete/skills_commit (git keeps history).`,
      );
    }
  }

  // 6. Flaky skills in the recent window.
  const flakyFindings: Array<Record<string, unknown>> = [];
  for (const name of committedSkills) {
    const recent = traces.getRecentRuns(name, analysis.flaky_window);
    if (recent.length < 3) continue;
    const failures = recent.filter((r) => !r.ok);
    const successes = recent.length - failures.length;
    const failRate = failures.length / recent.length;
    if (failures.length > 0 && successes > 0 && failRate >= 0.2) {
      const reasons: Record<string, number> = {};
      for (const f of failures) {
        const key = f.failure_reason ?? 'unknown';
        reasons[key] = (reasons[key] ?? 0) + 1;
      }
      flakyFindings.push({
        skill: name,
        window_runs: recent.length,
        successes,
        failures: failures.length,
        failure_rate: Math.round(failRate * 100) / 100,
        failure_reasons: reasons,
      });
      suggestions.push(
        `Skill ${name} is flaky: ${failures.length}/${recent.length} recent runs failed (${Object.entries(reasons).map(([r, c]) => `${r}×${c}`).join(', ')}). Reproduce the failure in a mocked test, inspect traces_recent, then patch and commit.`,
      );
    }
  }

  // 7. Expired and broken aliases.
  const aliasMap = await store.aliases.load();
  const now = new Date();
  const aliasViews = await store.aliases.list();
  const expiredAliases: Array<Record<string, unknown>> = [];
  for (const view of aliasViews) {
    if (!view.expired) continue;
    expiredAliases.push({ from: view.from, to: view.to, expires_at: view.expires_at, created_at: view.created_at });
  }
  for (const alias of expiredAliases) {
    suggestions.push(
      `Expired alias ${alias.from} -> ${alias.to} (expired ${String(alias.expires_at)}). Calls to "${alias.from}" no longer resolve. Re-create a rename/replacement if callers still need it, otherwise clean it up in the library.`,
    );
  }
  const brokenAliases: Array<Record<string, unknown>> = [];
  for (const view of aliasViews) {
    if (!view.active) continue;
    const res = resolveAlias(aliasMap, view.from, now);
    if (res.cycle) {
      brokenAliases.push({ from: view.from, resolved: res.resolved, cycle: true });
      suggestions.push(`Alias ${view.from} is part of a cycle (${res.chain.join(' -> ')}). Fix the alias map.`);
      continue;
    }
    if (res.expired) continue;
    const target = await store.readRel(store.relSkill(res.resolved));
    const draft = await store.getDraft('skill', res.resolved);
    if (target === null && !draft) {
      brokenAliases.push({ from: view.from, resolved: res.resolved, missing_target: true });
      suggestions.push(`Alias ${view.from} points to missing skill ${res.resolved}. Restore the skill or remove the alias.`);
    }
  }

  // Trace counts for totals (recentToolCalls is capped, so count via raw sequence rows is a lower bound; expose rows we have).
  const draftSkills = (await store.listDraftKind('skill')).map((d) => d.name);

  return {
    ok: true,
    generated_at: now.toISOString(),
    totals: {
      committed_skills: committedSkills.length,
      committed_libs: committedLibs.length,
      draft_skills: draftSkills,
      real_skill_runs: totalRealRuns,
      recorded_tool_calls: rows.length,
      tool_sequences: sequences.length,
    },
    repeated_sequences: {
      min_support: analysis.min_support,
      lengths: [analysis.ngram_min_len, analysis.ngram_max_len],
      sequences_analyzed: sequences.length,
      ngrams: repeated,
      note: repeated.length === 0
        ? `No repeated workflow reached support ${analysis.min_support} yet. This needs real tool-call traces.`
        : 'Polling/meta tools are excluded; volatile handles and numbers are normalized away.',
    },
    duplicate_code: {
      similarity_threshold: analysis.similarity_threshold,
      functions_analyzed: dupReport.functions_analyzed,
      duplicates: dupReport.duplicates,
      near_duplicates: dupReport.near_duplicates,
      suggestions: duplicateSuggestions,
    },
    similar_skills: similarSkills,
    zero_coverage_functions: {
      threshold_real_runs: minUses,
      skills_checked: coverageChecked,
      findings: zeroCoverageFindings,
      note: `Only skills with at least ${minUses} real runs on their current committed version are judged.`,
    },
    never_called_skills: {
      threshold_total_real_runs: minUses,
      total_real_runs: totalRealRuns,
      findings: neverCalledFindings,
      note: totalRealRuns < minUses
        ? `Not enough overall real skill runs yet (${totalRealRuns}/${minUses}); never-called analysis is withheld.`
        : 'Counts are all-time real runs per committed skill.',
    },
    flaky_skills: {
      window: analysis.flaky_window,
      findings: flakyFindings,
      note: 'Flaky = both successes and failures in the recent window with failure rate >= 20%.',
    },
    expired_aliases: expiredAliases,
    broken_aliases: brokenAliases,
    suggestions,
  };
}

