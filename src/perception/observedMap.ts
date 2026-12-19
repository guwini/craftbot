import Database from 'better-sqlite3';
import type { Vec3Like } from '../util/geometry.js';

export type EntityKind = 'hostile' | 'passive' | 'player' | 'item' | 'other';

export interface ObservedBlockInput {
  x: number;
  y: number;
  z: number;
  name: string;
}

export interface ObservedBlock {
  dimension: string;
  x: number;
  y: number;
  z: number;
  name: string;
  first_seen_at: number;
  last_seen_at: number;
  seen_count: number;
  confidence: number;
  last_seen_ago_s: number;
}

export interface ObservedEntityRecord {
  handle: string;
  dimension: string;
  name: string;
  kind: EntityKind;
  x: number;
  y: number;
  z: number;
  first_seen_at: number;
  last_seen_at: number;
  seen_count: number;
  last_distance: number;
  bearing: number;
  in_view: boolean;
  player_name?: string | null;
}

export interface ObservedEntity extends ObservedEntityRecord {
  confidence: number;
  last_seen_ago_s: number;
}

export type EntityUpsert = Omit<ObservedEntityRecord, 'first_seen_at' | 'seen_count' | 'in_view' | 'last_seen_at'> & {
  seen_at: number;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS blocks (
  dimension TEXT NOT NULL,
  x INTEGER NOT NULL,
  y INTEGER NOT NULL,
  z INTEGER NOT NULL,
  name TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  seen_count INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (dimension, x, y, z)
);
CREATE INDEX IF NOT EXISTS idx_blocks_name ON blocks (dimension, name);
CREATE TABLE IF NOT EXISTS entities (
  handle TEXT PRIMARY KEY,
  dimension TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  x REAL NOT NULL,
  y REAL NOT NULL,
  z REAL NOT NULL,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  seen_count INTEGER NOT NULL DEFAULT 1,
  last_distance REAL NOT NULL DEFAULT 0,
  bearing REAL NOT NULL DEFAULT 0,
  in_view INTEGER NOT NULL DEFAULT 1,
  player_name TEXT
);
CREATE INDEX IF NOT EXISTS idx_entities_dimension ON entities (dimension, in_view, last_seen_at);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export interface ObservedMapOptions {
  dbPath: string;
  memoryHalfLifeSeconds: number;
}

/**
 * Persistent, per-server memory of things the bot has actually perceived.
 * Nothing here is read from raw chunks. Every query is limited to this map.
 */
export class ObservedMap {
  private readonly db: Database.Database;
  private readonly halfLifeMs: number;

  constructor(options: ObservedMapOptions) {
    this.db = new Database(options.dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.exec(SCHEMA);
    this.halfLifeMs = Math.max(1, options.memoryHalfLifeSeconds) * 1000;
  }

  close(): void {
    this.db.close();
  }

  private confidence(timestamp: number, now: number): { confidence: number; ageS: number } {
    const ageMs = Math.max(0, now - timestamp);
    return {
      confidence: Math.round(Math.pow(0.5, ageMs / this.halfLifeMs) * 100) / 100,
      ageS: Math.round(ageMs / 100) / 10,
    };
  }

  upsertBlocks(dimension: string, blocks: ObservedBlockInput[], now = Date.now()): void {
    if (blocks.length === 0) return;
    const stmt = this.db.prepare(`
      INSERT INTO blocks (dimension, x, y, z, name, first_seen_at, last_seen_at, seen_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1)
      ON CONFLICT(dimension, x, y, z) DO UPDATE SET
        name = excluded.name,
        last_seen_at = excluded.last_seen_at,
        seen_count = blocks.seen_count + 1
    `);
    const tx = this.db.transaction((rows: ObservedBlockInput[]) => {
      for (const b of rows) {
        stmt.run(dimension, Math.floor(b.x), Math.floor(b.y), Math.floor(b.z), b.name, now, now);
      }
    });
    tx(blocks);
  }

  updateBlock(dimension: string, pos: Vec3Like, name: string, now = Date.now()): void {
    this.upsertBlocks(dimension, [{ x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z), name }], now);
  }

  removeBlock(dimension: string, x: number, y: number, z: number): void {
    this.db.prepare('DELETE FROM blocks WHERE dimension = ? AND x = ? AND y = ? AND z = ?').run(dimension, Math.floor(x), Math.floor(y), Math.floor(z));
  }

  private hydrateBlock(row: Omit<ObservedBlock, 'confidence' | 'last_seen_ago_s'>, now: number): ObservedBlock {
    const c = this.confidence(row.last_seen_at, now);
    return { ...row, confidence: c.confidence, last_seen_ago_s: c.ageS };
  }

  getBlock(dimension: string, x: number, y: number, z: number, now = Date.now()): ObservedBlock | null {
    const row = this.db.prepare(
      'SELECT dimension, x, y, z, name, first_seen_at, last_seen_at, seen_count FROM blocks WHERE dimension = ? AND x = ? AND y = ? AND z = ?',
    ).get(dimension, Math.floor(x), Math.floor(y), Math.floor(z)) as Omit<ObservedBlock, 'confidence' | 'last_seen_ago_s'> | undefined;
    return row ? this.hydrateBlock(row, now) : null;
  }

  /**
   * Query observed blocks in a cube around center and filter in JS. Radius is
   * a 3D Euclidean limit. Never touches the live world.
   */
  findBlocks(
    dimension: string,
    center: Vec3Like,
    radius: number,
    predicate: (name: string) => boolean,
    limit = 200,
    now = Date.now(),
  ): ObservedBlock[] {
    const r = Math.ceil(radius);
    const rows = this.db.prepare(`
      SELECT dimension, x, y, z, name, first_seen_at, last_seen_at, seen_count
      FROM blocks
      WHERE dimension = ? AND x BETWEEN ? AND ? AND y BETWEEN ? AND ? AND z BETWEEN ? AND ?
      LIMIT 100000
    `).all(
      dimension,
      Math.floor(center.x) - r, Math.ceil(center.x) + r,
      Math.floor(center.y) - r, Math.ceil(center.y) + r,
      Math.floor(center.z) - r, Math.ceil(center.z) + r,
    ) as Array<Omit<ObservedBlock, 'confidence' | 'last_seen_ago_s'>>;

    const r2 = radius * radius;
    const out: ObservedBlock[] = [];
    for (const row of rows) {
      if (!predicate(row.name)) continue;
      const dx = row.x + 0.5 - center.x;
      const dy = row.y + 0.5 - center.y;
      const dz = row.z + 0.5 - center.z;
      if (dx * dx + dy * dy + dz * dz > r2) continue;
      out.push(this.hydrateBlock(row, now));
    }
    out.sort((a, b) => {
      const da = (a.x - center.x) ** 2 + (a.y - center.y) ** 2 + (a.z - center.z) ** 2;
      const db = (b.x - center.x) ** 2 + (b.y - center.y) ** 2 + (b.z - center.z) ** 2;
      return da - db || b.last_seen_at - a.last_seen_at;
    });
    return out.slice(0, limit);
  }

  /** True when at least one observed block lies within `radius` blocks of pos. */
  hasNearbyBlock(dimension: string, pos: Vec3Like, radius = 2): boolean {
    const r = Math.ceil(radius);
    const row = this.db.prepare(`
      SELECT 1 AS hit FROM blocks
      WHERE dimension = ? AND x BETWEEN ? AND ? AND y BETWEEN ? AND ? AND z BETWEEN ? AND ?
      LIMIT 1
    `).get(
      dimension,
      Math.floor(pos.x) - r, Math.ceil(pos.x) + r,
      Math.floor(pos.y) - r, Math.ceil(pos.y) + r,
      Math.floor(pos.z) - r, Math.ceil(pos.z) + r,
    );
    return Boolean(row);
  }

  countBlocks(dimension: string): number {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM blocks WHERE dimension = ?').get(dimension) as { count: number };
    return row.count;
  }

  getEntity(handle: string, now = Date.now()): ObservedEntity | null {
    const row = this.db.prepare('SELECT * FROM entities WHERE handle = ?').get(handle) as EntityRow | undefined;
    return row ? this.hydrateEntity(row, now) : null;
  }

  private hydrateEntity(row: EntityRow, now: number): ObservedEntity {
    const c = this.confidence(row.last_seen_at, now);
    return {
      handle: row.handle,
      dimension: row.dimension,
      name: row.name,
      kind: row.kind as EntityKind,
      x: row.x,
      y: row.y,
      z: row.z,
      first_seen_at: row.first_seen_at,
      last_seen_at: row.last_seen_at,
      seen_count: row.seen_count,
      last_distance: row.last_distance,
      bearing: row.bearing,
      in_view: Boolean(row.in_view),
      player_name: row.player_name,
      confidence: c.confidence,
      last_seen_ago_s: c.ageS,
    };
  }

  upsertEntity(entity: EntityUpsert): void {
    this.db.prepare(`
      INSERT INTO entities (handle, dimension, name, kind, x, y, z, first_seen_at, last_seen_at, seen_count, last_distance, bearing, in_view, player_name)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 1, ?)
      ON CONFLICT(handle) DO UPDATE SET
        dimension = excluded.dimension,
        name = excluded.name,
        kind = excluded.kind,
        x = excluded.x,
        y = excluded.y,
        z = excluded.z,
        last_seen_at = excluded.last_seen_at,
        seen_count = entities.seen_count + 1,
        last_distance = excluded.last_distance,
        bearing = excluded.bearing,
        in_view = 1,
        player_name = excluded.player_name
    `).run(
      entity.handle, entity.dimension, entity.name, entity.kind,
      entity.x, entity.y, entity.z, entity.seen_at, entity.seen_at,
      entity.last_distance, entity.bearing, entity.player_name ?? null,
    );
  }

  /** Mark entities that were not seen this refresh as no longer in view. */
  markNotInView(dimension: string, visibleHandles: string[]): void {
    if (visibleHandles.length === 0) {
      this.db.prepare('UPDATE entities SET in_view = 0 WHERE dimension = ?').run(dimension);
      return;
    }
    const placeholders = visibleHandles.map(() => '?').join(',');
    this.db.prepare(`UPDATE entities SET in_view = 0 WHERE dimension = ? AND handle NOT IN (${placeholders})`).run(dimension, ...visibleHandles);
  }

  listEntities(dimension: string, options: { inViewOnly?: boolean; limit?: number; now?: number } = {}): ObservedEntity[] {
    const now = options.now ?? Date.now();
    const limit = options.limit ?? 50;
    const rows = options.inViewOnly
      ? this.db.prepare('SELECT * FROM entities WHERE dimension = ? AND in_view = 1 ORDER BY last_seen_at DESC LIMIT ?').all(dimension, limit) as EntityRow[]
      : this.db.prepare('SELECT * FROM entities WHERE dimension = ? ORDER BY last_seen_at DESC LIMIT ?').all(dimension, limit) as EntityRow[];
    return rows.map((row) => this.hydrateEntity(row, now));
  }

  getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

}

interface EntityRow {
  handle: string;
  dimension: string;
  name: string;
  kind: string;
  x: number;
  y: number;
  z: number;
  first_seen_at: number;
  last_seen_at: number;
  seen_count: number;
  last_distance: number;
  bearing: number;
  in_view: number;
  player_name: string | null;
}
