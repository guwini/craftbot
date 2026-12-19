import { readJson, writeJsonAtomic } from '../util/fs.js';

export interface AliasEntry {
  to: string;
  created_at: string;
  expires_at: string;
  ttl_days?: number;
}

export type AliasMap = Record<string, AliasEntry>;

export interface AliasResolution {
  name: string;
  resolved: string;
  chain: string[];
  expired: boolean;
  cycle: boolean;
  alias?: AliasEntry;
}

export interface AliasView extends AliasEntry {
  from: string;
  active: boolean;
  expired: boolean;
}

const NAME_PATTERN = /^[a-z][a-z0-9_-]{1,39}$/;

/** Resolve a rename chain until a missing, expired, or cyclic alias stops it. */
export function resolveAlias(map: AliasMap, name: string, now: Date = new Date()): AliasResolution {
  let current = name;
  const chain = [name];
  const visited = new Set<string>([name]);
  let expired = false;
  let cycle = false;
  let firstAlias: AliasEntry | undefined;
  while (Object.prototype.hasOwnProperty.call(map, current)) {
    const entry = map[current];
    if (!entry || typeof entry.to !== 'string') break;
    if (!firstAlias) firstAlias = entry;
    if (new Date(entry.expires_at).getTime() <= now.getTime()) {
      expired = true;
      break;
    }
    if (entry.to === current || visited.has(entry.to)) {
      cycle = true;
      break;
    }
    current = entry.to;
    visited.add(current);
    chain.push(current);
  }
  return { name, resolved: current, chain, expired, cycle, ...(firstAlias ? { alias: firstAlias } : {}) };
}

export function makeAliasEntry(from: string, to: string, ttlDays: number, now: Date = new Date()): AliasEntry {
  const expires = new Date(now.getTime() + Math.max(0, ttlDays) * 86400 * 1000);
  return { to, created_at: now.toISOString(), expires_at: expires.toISOString(), ttl_days: ttlDays };
}

/** Returns an error string if adding from->to would create a cycle or is invalid. */
export function validateNewAlias(map: AliasMap, from: string, to: string, now: Date = new Date()): string | null {
  if (!NAME_PATTERN.test(from) || !NAME_PATTERN.test(to)) return 'Alias names must match ^[a-z][a-z0-9_-]{1,39}$';
  if (from === to) return 'An alias cannot point to itself';
  const probe: AliasMap = { ...map };
  probe[from] = makeAliasEntry(from, to, 1, now);
  const res = resolveAlias(probe, from, now);
  if (res.cycle) return `Adding alias ${from} -> ${to} would create a cycle`;
  if (res.expired) return `Alias target ${to} does not resolve cleanly (expired alias in chain)`;
  return null;
}

/** Remove expired aliases in place; returns removed source names. */
export function pruneExpiredAliases(map: AliasMap, now: Date = new Date()): string[] {
  const removed: string[] = [];
  for (const [from, entry] of Object.entries(map)) {
    if (new Date(entry.expires_at).getTime() <= now.getTime()) {
      delete map[from];
      removed.push(from);
    }
  }
  return removed;
}

export function listAliasViews(map: AliasMap, now: Date = new Date()): AliasView[] {
  return Object.entries(map)
    .map(([from, entry]) => {
      const active = new Date(entry.expires_at).getTime() > now.getTime();
      return { from, ...entry, active, expired: !active };
    })
    .sort((a, b) => a.from.localeCompare(b.from));
}

export class AliasStore {
  constructor(
    private readonly file: string,
    private readonly defaultTtlDays: number,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async load(): Promise<AliasMap> {
    const data = await readJson<AliasMap>(this.file, {});
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  }

  async save(map: AliasMap): Promise<void> {
    await writeJsonAtomic(this.file, map);
  }

  async resolve(name: string): Promise<AliasResolution> {
    return resolveAlias(await this.load(), name, this.now());
  }

  async addAlias(from: string, to: string, ttlDays?: number): Promise<AliasEntry> {
    const map = await this.load();
    const now = this.now();
    const ttl = ttlDays ?? this.defaultTtlDays;
    const error = validateNewAlias(map, from, to, now);
    if (error) throw new Error(error);
    const entry = makeAliasEntry(from, to, ttl, now);
    map[from] = entry;
    await this.save(map);
    return entry;
  }

  async removeAlias(from: string): Promise<boolean> {
    const map = await this.load();
    if (!Object.prototype.hasOwnProperty.call(map, from)) return false;
    delete map[from];
    await this.save(map);
    return true;
  }

  async list(): Promise<AliasView[]> {
    return listAliasViews(await this.load(), this.now());
  }

  async pruneExpired(): Promise<string[]> {
    const map = await this.load();
    const removed = pruneExpiredAliases(map, this.now());
    if (removed.length > 0) await this.save(map);
    return removed;
  }

  async resolveActive(name: string): Promise<string> {
    const res = await this.resolve(name);
    return res.expired || res.cycle ? name : res.resolved;
  }
}
