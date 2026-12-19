import fsp from 'node:fs/promises';
import path from 'node:path';
import type { AliasMap } from './aliases.js';
import { buildModuleGraph } from '../runtime/moduleGraph.js';
import type { SandboxRunner, SandboxStatus } from '../runtime/sandbox.js';

export interface TestRunOptions {
  /** Draft/committed overlays keyed by logical id, e.g. library/skills/x.js. */
  overrides?: Map<string, string>;
  aliases?: AliasMap;
  timeoutMs?: number;
}

export interface TestRunResult {
  ok: boolean;
  passed: number;
  failed: number;
  status: SandboxStatus | 'missing_test' | 'graph_error';
  error: string | null;
  duration_ms: number;
  coverage: string[];
  test_module: string;
  skill_module: string;
}

/**
 * Run library/tests/<skill>.test.js against a mocked API in the sandbox. No
 * game connection is needed and no Player API call is sent to the parent.
 */
export class SkillTestRunner {
  constructor(
    private readonly sandbox: SandboxRunner,
    private readonly paths: { libraryDir: string; builtinDir: string },
  ) {}

  async run(skillName: string, options: TestRunOptions = {}): Promise<TestRunResult> {
    const started = Date.now();
    const testId = `library/tests/${skillName}.test.js`;
    const skillId = `library/skills/${skillName}.js`;
    const overrides = new Map(options.overrides ?? []);
    const result = (partial: Partial<TestRunResult> & { ok: boolean; status: TestRunResult['status']; error: string | null }): TestRunResult => ({
      passed: partial.ok ? 1 : 0,
      failed: partial.ok ? 0 : 1,
      duration_ms: Date.now() - started,
      coverage: [],
      test_module: testId,
      skill_module: skillId,
      ...partial,
    });

    if (!overrides.has(testId)) {
      try {
        const source = await fsp.readFile(path.join(this.paths.libraryDir, 'tests', `${skillName}.test.js`), 'utf8');
        overrides.set(testId, source);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return result({ ok: false, status: 'missing_test', error: `Missing tests/${skillName}.test.js. Write a test with skills_write (type=test, name=${skillName}) before committing.` });
        }
        return result({ ok: false, status: 'graph_error', error: String(error) });
      }
    }
    if (!overrides.has(skillId)) {
      try {
        const source = await fsp.readFile(path.join(this.paths.libraryDir, 'skills', `${skillName}.js`), 'utf8');
        overrides.set(skillId, source);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return result({ ok: false, status: 'graph_error', error: `Skill "${skillName}" does not exist.` });
        }
        return result({ ok: false, status: 'graph_error', error: String(error) });
      }
    }

    let graph;
    try {
      graph = await buildModuleGraph({
        libraryDir: this.paths.libraryDir,
        builtinDir: this.paths.builtinDir,
        entries: [testId, skillId],
        overrides,
        aliases: options.aliases,
      });
    } catch (error) {
      return result({ ok: false, status: 'graph_error', error: error instanceof Error ? error.message : String(error) });
    }

    const handle = this.sandbox.run({
      mode: 'test',
      modules: graph.modules,
      resolutions: graph.resolutions,
      entry: testId,
      skillEntry: skillId,
      params: {},
      timeoutMs: options.timeoutMs ?? 8000,
      maxSteps: 1000,
    });
    const outcome = await handle.promise;
    const ok = outcome.ok && outcome.status === 'completed';
    return result({
      ok,
      status: outcome.status,
      error: ok ? null : (outcome.error ?? outcome.reason ?? 'test failed'),
      coverage: outcome.coverage,
    });
  }
}
