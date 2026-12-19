import fsp from 'node:fs/promises';
import path from 'node:path';
import { errorMessage } from '../util/errors.js';
import { ensureDir, readJson, writeJsonAtomic } from '../util/fs.js';
import { isFiniteVec, roundVec, type Vec3Like } from '../util/geometry.js';

export interface Waypoint {
  name: string;
  position: Vec3Like;
  note: string;
  created_at: string;
  updated_at: string;
}

export interface ContainerItem {
  name: string;
  count: number;
}

export interface ContainerRecord {
  key: string;
  dimension: string;
  position: Vec3Like;
  items: ContainerItem[];
  note: string;
  updated_at: string;
}

export interface Goal {
  id: string;
  text: string;
  status: 'active' | 'done' | 'blocked';
  note: string;
  created_at: string;
  updated_at: string;
}

export interface NoteEntry {
  id: string;
  scope: 'world' | 'universal';
  text: string;
  tags: string[];
  created_at: string;
}

export type MemoryResult = Record<string, unknown> & { ok: boolean; reason?: string };

const NOTE_PATTERN = /^- \[(n_[a-z0-9]+)\] \[([^\]]+)\] (?:\[([^\]]*)\] )?(.*)$/;

function nowIso(): string {
  return new Date().toISOString();
}

function id(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function singleLine(text: string, max = 2000): string {
  return text.replace(/[\r\n]+/g, ' ').trim().slice(0, max);
}

function normalizeTags(tags: string[] | undefined): string[] {
  if (!tags) return [];
  return tags
    .map((tag) => tag.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24))
    .filter(Boolean)
    .slice(0, 8);
}

/**
 * Per-server world memory plus the two lesson logs. Universal lessons live in
 * library/notes/universal.md; world lessons live in worlds/<id>/notes.md.
 */
export class WorldMemory {
  readonly dir: string;
  private readonly waypointsFile: string;
  private readonly containersFile: string;
  private readonly goalsFile: string;
  private readonly worldNotesFile: string;
  private readonly universalNotesFile: string;

  constructor(options: { worldDir: string; libraryDir: string }) {
    this.dir = options.worldDir;
    this.waypointsFile = path.join(this.dir, 'waypoints.json');
    this.containersFile = path.join(this.dir, 'containers.json');
    this.goalsFile = path.join(this.dir, 'goals.json');
    this.worldNotesFile = path.join(this.dir, 'notes.md');
    this.universalNotesFile = path.join(options.libraryDir, 'notes', 'universal.md');
  }

  async init(): Promise<void> {
    await ensureDir(this.dir);
    await ensureDir(path.dirname(this.universalNotesFile));
    await this.ensureJson(this.waypointsFile, {});
    await this.ensureJson(this.containersFile, {});
    await this.ensureJson(this.goalsFile, []);
    await this.ensureNotesFile(this.worldNotesFile, '# World notes\n\n');
    await this.ensureNotesFile(this.universalNotesFile, '# Universal lessons\n\n');
  }

  private async ensureJson(file: string, fallback: unknown): Promise<void> {
    try {
      await fsp.access(file);
    } catch {
      await writeJsonAtomic(file, fallback);
    }
  }

  private async ensureNotesFile(file: string, header: string): Promise<void> {
    try {
      await fsp.access(file);
    } catch {
      await fsp.writeFile(file, header, 'utf8');
    }
  }

  // ---------- Waypoints ----------

  async listWaypoints(): Promise<Waypoint[]> {
    const data = await readJson<Record<string, Waypoint>>(this.waypointsFile, {});
    return Object.values(data).sort((a, b) => a.name.localeCompare(b.name));
  }

  async getWaypoint(name: string): Promise<Waypoint | null> {
    const data = await readJson<Record<string, Waypoint>>(this.waypointsFile, {});
    return data[name] ?? null;
  }

  async setWaypoint(name: string, position: Vec3Like, note = ''): Promise<Waypoint> {
    const cleanName = name.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(cleanName)) {
      throw new Error('Waypoint name must match ^[a-z0-9][a-z0-9_-]{0,39}$');
    }
    if (!isFiniteVec(position)) throw new Error('Waypoint position must have finite x, y, z');
    const data = await readJson<Record<string, Waypoint>>(this.waypointsFile, {});
    const existing = data[cleanName];
    const ts = nowIso();
    const wp: Waypoint = {
      name: cleanName,
      position: roundVec(position, 1),
      note: singleLine(note, 300),
      created_at: existing?.created_at ?? ts,
      updated_at: ts,
    };
    data[cleanName] = wp;
    await writeJsonAtomic(this.waypointsFile, data);
    return wp;
  }

  async deleteWaypoint(name: string): Promise<boolean> {
    const data = await readJson<Record<string, Waypoint>>(this.waypointsFile, {});
    if (!(name in data)) return false;
    delete data[name];
    await writeJsonAtomic(this.waypointsFile, data);
    return true;
  }

  // ---------- Containers ----------

  async listContainers(): Promise<ContainerRecord[]> {
    const data = await readJson<Record<string, ContainerRecord>>(this.containersFile, {});
    return Object.values(data).sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }

  async getContainer(key: string): Promise<ContainerRecord | null> {
    const data = await readJson<Record<string, ContainerRecord>>(this.containersFile, {});
    return data[key] ?? null;
  }

  async setContainer(input: {
    key?: string;
    dimension: string;
    position: Vec3Like;
    items: ContainerItem[];
    note?: string;
  }): Promise<ContainerRecord> {
    if (!isFiniteVec(input.position)) throw new Error('Container position must have finite x, y, z');
    const pos = roundVec(input.position, 0);
    const key = input.key ?? `${input.dimension}:${pos.x},${pos.y},${pos.z}`;
    const data = await readJson<Record<string, ContainerRecord>>(this.containersFile, {});
    const items = input.items
      .filter((i) => typeof i.name === 'string' && i.name.length > 0 && Number.isFinite(i.count) && i.count > 0)
      .map((i) => ({ name: i.name, count: Math.floor(i.count) }))
      .slice(0, 200);
    const record: ContainerRecord = {
      key,
      dimension: input.dimension,
      position: pos,
      items,
      note: singleLine(input.note ?? data[key]?.note ?? '', 300),
      updated_at: nowIso(),
    };
    data[key] = record;
    await writeJsonAtomic(this.containersFile, data);
    return record;
  }

  async deleteContainer(key: string): Promise<boolean> {
    const data = await readJson<Record<string, ContainerRecord>>(this.containersFile, {});
    if (!(key in data)) return false;
    delete data[key];
    await writeJsonAtomic(this.containersFile, data);
    return true;
  }

  // ---------- Notes / lessons ----------

  private notesPath(scope: 'world' | 'universal'): string {
    return scope === 'universal' ? this.universalNotesFile : this.worldNotesFile;
  }

  async listNotes(scope: 'world' | 'universal', query?: string): Promise<NoteEntry[]> {
    let content = '';
    try {
      content = await fsp.readFile(this.notesPath(scope), 'utf8');
    } catch {
      return [];
    }
    const needle = query?.trim().toLowerCase();
    const out: NoteEntry[] = [];
    for (const line of content.split('\n')) {
      const match = NOTE_PATTERN.exec(line);
      if (!match) continue;
      const entry: NoteEntry = {
        id: match[1],
        scope,
        created_at: match[2],
        tags: (match[3] ?? '').split(/\s+/).filter(Boolean),
        text: match[4],
      };
      if (needle && !`${entry.text} ${entry.tags.join(' ')}`.toLowerCase().includes(needle)) continue;
      out.push(entry);
    }
    return out;
  }

  async addNote(scope: 'world' | 'universal', text: string, tags: string[] = []): Promise<NoteEntry> {
    const clean = singleLine(text, 1200);
    if (!clean) throw new Error('Note text is empty');
    const entry: NoteEntry = {
      id: id('n'),
      scope,
      text: clean,
      tags: normalizeTags(tags),
      created_at: nowIso(),
    };
    const file = this.notesPath(scope);
    let content = '';
    try {
      content = await fsp.readFile(file, 'utf8');
    } catch {
      content = scope === 'universal' ? '# Universal lessons\n\n' : '# World notes\n\n';
    }
    if (!content.endsWith('\n')) content += '\n';
    content += this.formatNote(entry) + '\n';
    await fsp.writeFile(file, content, 'utf8');
    return entry;
  }

  private formatNote(entry: NoteEntry): string {
    const tags = entry.tags.length > 0 ? `[${entry.tags.join(' ')}] ` : '';
    return `- [${entry.id}] [${entry.created_at}] ${tags}${entry.text}`;
  }

  async deleteNote(scope: 'world' | 'universal', noteId: string): Promise<boolean> {
    const file = this.notesPath(scope);
    let content: string;
    try {
      content = await fsp.readFile(file, 'utf8');
    } catch {
      return false;
    }
    const lines = content.split('\n');
    let removed = false;
    const kept = lines.filter((line) => {
      const match = NOTE_PATTERN.exec(line);
      if (match && match[1] === noteId) {
        removed = true;
        return false;
      }
      return true;
    });
    if (!removed) return false;
    await fsp.writeFile(file, kept.join('\n'), 'utf8');
    return true;
  }

  // ---------- Goal stack ----------

  async listGoals(): Promise<Goal[]> {
    return readJson<Goal[]>(this.goalsFile, []);
  }

  async pushGoal(text: string, note = ''): Promise<Goal> {
    const clean = singleLine(text, 500);
    if (!clean) throw new Error('Goal text is empty');
    const goals = await this.listGoals();
    const ts = nowIso();
    const goal: Goal = { id: id('g'), text: clean, status: 'active', note: singleLine(note, 300), created_at: ts, updated_at: ts };
    goals.push(goal);
    await writeJsonAtomic(this.goalsFile, goals);
    return goal;
  }

  async updateGoal(input: { id?: string; status?: Goal['status']; note?: string; text?: string }): Promise<Goal | null> {
    const goals = await this.listGoals();
    if (goals.length === 0) return null;
    let index = goals.length - 1;
    if (input.id) {
      index = goals.findIndex((g) => g.id === input.id);
      if (index < 0) return null;
    }
    const current = goals[index];
    const updated: Goal = {
      ...current,
      status: input.status ?? current.status,
      note: input.note !== undefined ? singleLine(input.note, 300) : current.note,
      text: input.text !== undefined ? singleLine(input.text, 500) : current.text,
      updated_at: nowIso(),
    };
    goals[index] = updated;
    await writeJsonAtomic(this.goalsFile, goals);
    return updated;
  }

  async popGoal(): Promise<Goal | null> {
    const goals = await this.listGoals();
    const goal = goals.pop() ?? null;
    if (goal) await writeJsonAtomic(this.goalsFile, goals);
    return goal;
  }

  // ---------- Tool helpers ----------

  async waypointTool(args: { action: string; name?: string; position?: Vec3Like; note?: string }): Promise<MemoryResult> {
    try {
      switch (args.action) {
        case 'list':
          return { ok: true, waypoints: await this.listWaypoints() };
        case 'get': {
          const wp = args.name ? await this.getWaypoint(args.name.toLowerCase()) : null;
          return wp ? { ok: true, waypoint: wp } : { ok: false, reason: 'waypoint_not_found' };
        }
        case 'set': {
          if (!args.name || !args.position) return { ok: false, reason: 'missing_arguments' };
          return { ok: true, waypoint: await this.setWaypoint(args.name, args.position, args.note ?? '') };
        }
        case 'delete': {
          if (!args.name) return { ok: false, reason: 'missing_arguments' };
          const removed = await this.deleteWaypoint(args.name.toLowerCase());
          return removed ? { ok: true } : { ok: false, reason: 'waypoint_not_found' };
        }
        default:
          return { ok: false, reason: 'unknown_action' };
      }
    } catch (error) {
      return { ok: false, reason: 'memory_error', message: errorMessage(error) };
    }
  }

  async containerTool(args: {
    action: string;
    key?: string;
    dimension?: string;
    position?: Vec3Like;
    items?: ContainerItem[];
    note?: string;
  }): Promise<MemoryResult> {
    try {
      switch (args.action) {
        case 'list':
          return { ok: true, containers: await this.listContainers() };
        case 'get': {
          const record = args.key ? await this.getContainer(args.key) : null;
          return record ? { ok: true, container: record } : { ok: false, reason: 'container_not_found' };
        }
        case 'set': {
          if (!args.dimension || !args.position || !Array.isArray(args.items)) return { ok: false, reason: 'missing_arguments' };
          return { ok: true, container: await this.setContainer({ key: args.key, dimension: args.dimension, position: args.position, items: args.items, note: args.note }) };
        }
        case 'delete': {
          if (!args.key) return { ok: false, reason: 'missing_arguments' };
          const removed = await this.deleteContainer(args.key);
          return removed ? { ok: true } : { ok: false, reason: 'container_not_found' };
        }
        default:
          return { ok: false, reason: 'unknown_action' };
      }
    } catch (error) {
      return { ok: false, reason: 'memory_error', message: errorMessage(error) };
    }
  }

  async noteTool(args: {
    action: string;
    scope?: 'world' | 'universal';
    text?: string;
    tags?: string[];
    query?: string;
    id?: string;
  }): Promise<MemoryResult> {
    try {
      const scope = args.scope ?? 'world';
      switch (args.action) {
        case 'list':
        case 'search':
          return { ok: true, scope, notes: await this.listNotes(scope, args.action === 'search' ? args.query : undefined) };
        case 'add': {
          if (!args.text) return { ok: false, reason: 'missing_arguments' };
          return { ok: true, note: await this.addNote(scope, args.text, args.tags ?? []) };
        }
        case 'delete': {
          if (!args.id) return { ok: false, reason: 'missing_arguments' };
          const removed = await this.deleteNote(scope, args.id);
          return removed ? { ok: true } : { ok: false, reason: 'note_not_found' };
        }
        default:
          return { ok: false, reason: 'unknown_action' };
      }
    } catch (error) {
      return { ok: false, reason: 'memory_error', message: errorMessage(error) };
    }
  }

  async goalTool(args: { action: string; text?: string; note?: string; id?: string; status?: Goal['status'] }): Promise<MemoryResult> {
    try {
      switch (args.action) {
        case 'list': {
          const goals = await this.listGoals();
          return { ok: true, goals, top: goals.length > 0 ? goals[goals.length - 1] : null };
        }
        case 'push': {
          if (!args.text) return { ok: false, reason: 'missing_arguments' };
          const goal = await this.pushGoal(args.text, args.note ?? '');
          return { ok: true, goal, goals: await this.listGoals() };
        }
        case 'update': {
          const goal = await this.updateGoal({ id: args.id, status: args.status, note: args.note, text: args.text });
          return goal ? { ok: true, goal, goals: await this.listGoals() } : { ok: false, reason: 'goal_not_found' };
        }
        case 'pop': {
          const goal = await this.popGoal();
          return goal ? { ok: true, popped: goal, goals: await this.listGoals() } : { ok: false, reason: 'goal_stack_empty' };
        }
        default:
          return { ok: false, reason: 'unknown_action' };
      }
    } catch (error) {
      return { ok: false, reason: 'memory_error', message: errorMessage(error) };
    }
  }
}
