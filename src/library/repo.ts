import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { simpleGit, type SimpleGit } from 'simple-git';
import { ensureDir, writeJsonAtomic } from '../util/fs.js';
import { AliasStore } from './aliases.js';

export type DraftKind = 'skill' | 'lib' | 'test' | 'rename' | 'delete';

export interface DraftRecord {
  kind: DraftKind;
  /** Skill/lib name, test target skill, rename old name, or delete name. */
  name: string;
  /** For kind=delete: which namespace is deleted. */
  target_kind?: 'skill' | 'lib' | 'test';
  code?: string;
  new_name?: string;
  base_commit?: string;
  created_at: string;
  updated_at: string;
}

export interface LibraryStoreOptions {
  libraryDir: string;
  seedDir: string;
  builtinDir: string;
  repoBuiltinDir: string;
  aliasTtlDays: number;
}

function copyDirRecursive(src: string, dst: string, overwrite: boolean): void {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === '.craftbot') continue;
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(from, to, overwrite);
    } else if (entry.isFile()) {
      if (overwrite || !fs.existsSync(to)) fs.copyFileSync(from, to);
    }
  }
}

/**
 * Owns the git-backed skill library, trusted builtin copy, and draft storage.
 * All paths are computed here from validated slugs; agent tools never pass a
 * filesystem path.
 */
export class LibraryStore {
  readonly libraryDir: string;
  readonly builtinDir: string;
  readonly seedDir: string;
  readonly repoBuiltinDir: string;
  readonly draftsDir: string;
  readonly stateDir: string;
  readonly aliases: AliasStore;
  readonly git: SimpleGit;

  constructor(options: LibraryStoreOptions) {
    this.libraryDir = options.libraryDir;
    this.builtinDir = options.builtinDir;
    this.seedDir = options.seedDir;
    this.repoBuiltinDir = options.repoBuiltinDir;
    this.draftsDir = path.join(options.libraryDir, '.craftbot', 'drafts');
    this.stateDir = path.join(options.libraryDir, '.craftbot', 'state');
    this.aliases = new AliasStore(path.join(options.libraryDir, 'aliases.json'), options.aliasTtlDays);
    this.git = simpleGit({ baseDir: options.libraryDir });
  }

  relSkill(name: string): string {
    return `skills/${name}.js`;
  }

  relLib(name: string): string {
    return `lib/${name}.js`;
  }

  relTest(skill: string): string {
    return `tests/${skill}.test.js`;
  }

  abs(relPath: string): string {
    return path.join(this.libraryDir, relPath);
  }

  async init(): Promise<void> {
    await ensureDir(this.libraryDir);
    for (const rel of ['skills', 'lib', 'tests', 'watchers', 'notes']) {
      await ensureDir(path.join(this.libraryDir, rel));
    }
    await ensureDir(this.draftsDir);
    await ensureDir(this.stateDir);
    await ensureDir(this.builtinDir);

    // Trusted modules are refreshed from the repo on every start so the copy
    // in MC_AGENT_HOME/builtin never drifts from shipped defaults.
    copyDirRecursive(this.repoBuiltinDir, this.builtinDir, true);

    const gitDir = path.join(this.libraryDir, '.git');
    const fresh = !fs.existsSync(gitDir);
    const gitignore = path.join(this.libraryDir, '.gitignore');
    if (!fs.existsSync(gitignore)) {
      await fsp.writeFile(gitignore, '.craftbot/\n', 'utf8');
    }
    const universalNotes = path.join(this.libraryDir, 'notes', 'universal.md');
    if (!fs.existsSync(universalNotes)) {
      await fsp.writeFile(universalNotes, '# Universal lessons\n\n', 'utf8');
    }
    const aliasesFile = path.join(this.libraryDir, 'aliases.json');
    if (!fs.existsSync(aliasesFile)) await writeJsonAtomic(aliasesFile, {});

    if (fresh) {
      // Seed exactly one tiny example skill and its test, shipped from the repo.
      copyDirRecursive(this.seedDir, this.libraryDir, false);
      if (!fs.existsSync(aliasesFile)) await writeJsonAtomic(aliasesFile, {});
      await this.git.raw(['init', '-b', 'main']);
      await this.git.addConfig('user.name', 'craftbot');
      await this.git.addConfig('user.email', 'craftbot@localhost');
      await this.git.raw(['add', '-A']);
      const status = await this.git.status();
      if (status.staged.length > 0 || status.created.length > 0) {
        await this.git.commit('Seed skill library');
        await this.git.raw(['tag', 'craftbot-seed']);
      }
    } else {
      // Existing repository: make sure the ignored draft/state directories stay untracked.
      await this.git.addConfig('user.name', 'craftbot');
      await this.git.addConfig('user.email', 'craftbot@localhost');
    }
  }

  async readRel(relPath: string): Promise<string | null> {
    try {
      return await fsp.readFile(this.abs(relPath), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async writeRel(relPath: string, content: string): Promise<void> {
    const file = this.abs(relPath);
    await ensureDir(path.dirname(file));
    await fsp.writeFile(file, content, 'utf8');
  }

  async removeRel(relPath: string): Promise<boolean> {
    try {
      await fsp.unlink(this.abs(relPath));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  async existsRel(relPath: string): Promise<boolean> {
    try {
      await fsp.access(this.abs(relPath));
      return true;
    } catch {
      return false;
    }
  }

  async head(): Promise<string> {
    try {
      return (await this.git.revparse(['HEAD'])).trim();
    } catch {
      return 'uncommitted';
    }
  }

  async headShort(): Promise<string> {
    const head = await this.head();
    return head === 'uncommitted' ? head : head.slice(0, 12);
  }

  async showAt(commit: string, relPath: string): Promise<string | null> {
    try {
      return await this.git.show([`${commit}:${relPath}`]);
    } catch {
      return null;
    }
  }

  async history(relPath: string, limit = 20): Promise<Array<{ hash: string; date: string; message: string }>> {
    const n = Math.max(1, Math.min(100, Math.floor(limit)));
    try {
      const raw = await this.git.raw(['log', '--follow', '--format=%H%x1f%aI%x1f%s', '-n', String(n), '--', relPath]);
      return raw.split('\n').filter(Boolean).map((line) => {
        const [hash = '', date = '', message = ''] = line.split('\x1f');
        return { hash, date, message };
      });
    } catch {
      return [];
    }
  }

  async tagPrevious(skillName: string, commit: string, now = new Date()): Promise<string> {
    const stamp = now.toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
    let tag = `craftbot-prev-${skillName}-${stamp}`;
    let suffix = 1;
    // Ensure uniqueness if two skills commit in the same second.
    while (true) {
      try {
        await this.git.raw(['rev-parse', '-q', '--verify', `refs/tags/${tag}`]);
        suffix += 1;
        tag = `craftbot-prev-${skillName}-${stamp}-${suffix}`;
      } catch {
        break;
      }
    }
    await this.git.raw(['tag', tag, commit]);
    return tag;
  }

  async commitPaths(paths: string[], message: string): Promise<string> {
    if (paths.length === 0) throw new Error('nothing_to_commit');
    await this.git.raw(['add', '-A', '--', ...paths]);
    const status = await this.git.status();
    if (status.staged.length === 0 && status.created.length === 0 && status.deleted.length === 0 && status.renamed.length === 0) {
      const diffCached = await this.git.raw(['diff', '--cached', '--name-only']);
      if (!diffCached.trim()) throw new Error('nothing_to_commit');
    }
    await this.git.commit(message);
    return (await this.git.revparse(['HEAD'])).trim();
  }

  async addAndCommit(paths: string[], message: string): Promise<string | null> {
    if (paths.length === 0) return null;
    await this.git.raw(['add', '-A', '--', ...paths]);
    const diffCached = (await this.git.raw(['diff', '--cached', '--name-only'])).trim();
    if (!diffCached) return null;
    await this.git.commit(message);
    return (await this.git.revparse(['HEAD'])).trim();
  }

  // ---------- Drafts ----------

  private draftDir(kind: DraftKind, targetKind?: 'skill' | 'lib' | 'test'): string {
    const map: Record<DraftKind, string> = { skill: 'skills', lib: 'libs', test: 'tests', rename: 'renames', delete: 'deletes' };
    const base = path.join(this.draftsDir, map[kind]);
    return kind === 'delete' && targetKind ? path.join(base, targetKind) : base;
  }

  private draftFile(kind: DraftKind, name: string, targetKind?: 'skill' | 'lib' | 'test'): string {
    return path.join(this.draftDir(kind, targetKind), `${name}.json`);
  }

  async getDraft(kind: DraftKind, name: string, targetKind?: 'skill' | 'lib' | 'test'): Promise<DraftRecord | null> {
    try {
      const raw = await fsp.readFile(this.draftFile(kind, name, targetKind), 'utf8');
      return JSON.parse(raw) as DraftRecord;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async putDraft(draft: DraftRecord): Promise<void> {
    const file = this.draftFile(draft.kind, draft.name, draft.target_kind);
    await ensureDir(path.dirname(file));
    await writeJsonAtomic(file, draft);
  }

  async removeDraft(kind: DraftKind, name: string, targetKind?: 'skill' | 'lib' | 'test'): Promise<boolean> {
    try {
      await fsp.unlink(this.draftFile(kind, name, targetKind));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  async listDraftKind(kind: DraftKind): Promise<DraftRecord[]> {
    const bases = kind === 'delete'
      ? (['skill', 'lib', 'test'] as const).map((target) => path.join(this.draftsDir, 'deletes', target))
      : [this.draftDir(kind)];
    const out: DraftRecord[] = [];
    for (const dir of bases) {
      let entries: string[];
      try {
        entries = await fsp.readdir(dir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      for (const file of entries.filter((f) => f.endsWith('.json')).sort()) {
        try {
          out.push(JSON.parse(await fsp.readFile(path.join(dir, file), 'utf8')) as DraftRecord);
        } catch {
          // ignore corrupt draft metadata; listDrafts still reports others
        }
      }
    }
    return out;
  }

  async listAllDrafts(): Promise<DraftRecord[]> {
    const kinds: DraftKind[] = ['skill', 'lib', 'test', 'rename', 'delete'];
    const out: DraftRecord[] = [];
    for (const kind of kinds) out.push(...(await this.listDraftKind(kind)));
    return out;
  }

  async clearDrafts(): Promise<void> {
    const removeJson = async (dir: string): Promise<void> => {
      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await removeJson(full);
        else if (entry.name.endsWith('.json')) await fsp.unlink(full).catch(() => undefined);
      }
    };
    await removeJson(this.draftsDir);
  }

  async listCommitted(kind: 'skills' | 'libs' | 'tests'): Promise<string[]> {
    const relDir = kind === 'skills' ? 'skills' : kind === 'libs' ? 'lib' : 'tests';
    try {
      const files = await fsp.readdir(path.join(this.libraryDir, relDir));
      const suffix = kind === 'tests' ? '.test.js' : '.js';
      return files.filter((f) => f.endsWith(suffix)).map((f) => f.slice(0, -suffix.length)).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }
}
