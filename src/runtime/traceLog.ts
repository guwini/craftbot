import Database from 'better-sqlite3';
import type { TraceSequenceRow } from '../library/analysis/ngram.js';

export interface ToolCallInput {
  session_id: string;
  role: string;
  tool: string;
  args: unknown;
  result: unknown;
  ok: boolean;
  duration_ms: number;
  job_id?: string | null;
  skill?: string | null;
  version?: string | null;
}

export interface SkillRunInput {
  job_id: string;
  skill: string;
  version: string;
  ok: boolean;
  duration_ms: number;
  failure_reason: string | null;
  error: string | null;
  coverage: string[];
  params: unknown;
  result: unknown;
  interrupted: boolean;
  status: string;
}

export interface SkillRunRow {
  id: number;
  ts: string;
  job_id: string;
  skill: string;
  version: string;
  ok: number;
  duration_ms: number;
  failure_reason: string | null;
  error: string | null;
  coverage_json: string;
  interrupted: number;
  status: string;
}

export interface SkillStats {
  skill: string;
  runs: number;
  successes: number;
  failures: number;
  success_rate: number;
  avg_duration_ms: number;
  last_run_at: string | null;
  failure_reasons: Record<string, number>;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tool_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  session_id TEXT NOT NULL,
  role TEXT NOT NULL,
  tool TEXT NOT NULL,
  args_json TEXT,
  result_json TEXT,
  ok INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  job_id TEXT,
  skill TEXT,
  version TEXT
);
CREATE INDEX IF NOT EXISTS idx_tool_calls_ts ON tool_calls (ts);
CREATE INDEX IF NOT EXISTS idx_tool_calls_tool ON tool_calls (tool, ts);
CREATE TABLE IF NOT EXISTS skill_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  job_id TEXT NOT NULL,
  skill TEXT NOT NULL,
  version TEXT NOT NULL,
  ok INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  failure_reason TEXT,
  error TEXT,
  coverage_json TEXT NOT NULL,
  params_json TEXT,
  result_json TEXT,
  interrupted INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_skill_runs_skill ON skill_runs (skill, ts);
`;

function safeJson(value: unknown, maxLength = 10000): string {
  try {
    const text = JSON.stringify(value, (_key, val) => {
      if (typeof val === 'string' && val.length > 3000 && /^[A-Za-z0-9+/=]+$/.test(val.slice(0, 200))) return '[image data omitted]';
      return val;
    });
    if (text === undefined) return 'null';
    return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
  } catch {
    return '"[unserializable]"';
  }
}

/**
 * Append-only SQLite telemetry: every MCP tool call and every real skill run
 * (with coverage, failure reason, duration, and git version).
 */
export class TraceLog {
  private readonly db: Database.Database;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  recordToolCall(input: ToolCallInput): number {
    const info = this.db.prepare(`
      INSERT INTO tool_calls (ts, session_id, role, tool, args_json, result_json, ok, duration_ms, job_id, skill, version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      new Date().toISOString(), input.session_id, input.role, input.tool,
      safeJson(input.args, 6000), safeJson(input.result, 12000), input.ok ? 1 : 0,
      Math.max(0, Math.round(input.duration_ms)), input.job_id ?? null, input.skill ?? null, input.version ?? null,
    );
    return Number(info.lastInsertRowid);
  }

  recordSkillRun(input: SkillRunInput): number {
    const info = this.db.prepare(`
      INSERT INTO skill_runs (ts, job_id, skill, version, ok, duration_ms, failure_reason, error, coverage_json, params_json, result_json, interrupted, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      new Date().toISOString(), input.job_id, input.skill, input.version, input.ok ? 1 : 0,
      Math.max(0, Math.round(input.duration_ms)), input.failure_reason, input.error,
      JSON.stringify(input.coverage ?? []), safeJson(input.params, 4000), safeJson(input.result, 8000),
      input.interrupted ? 1 : 0, input.status,
    );
    return Number(info.lastInsertRowid);
  }

  recentToolCalls(options: { limit?: number; tool?: string; ok?: boolean } = {}): Array<Record<string, unknown>> {
    const limit = Math.max(1, Math.min(200, options.limit ?? 20));
    const where: string[] = [];
    const params: unknown[] = [];
    if (options.tool) { where.push('tool = ?'); params.push(options.tool); }
    if (options.ok !== undefined) { where.push('ok = ?'); params.push(options.ok ? 1 : 0); }
    const sql = `SELECT id, ts, session_id, role, tool, args_json, result_json, ok, duration_ms, job_id, skill, version FROM tool_calls ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`;
    const rows = this.db.prepare(sql).all(...params, limit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      ...row,
      ok: Boolean(row.ok),
      args: parseJsonSafe(row.args_json),
      result: parseJsonSafe(row.result_json),
      args_json: undefined,
      result_json: undefined,
    }));
  }

  recentSkillRuns(options: { limit?: number; skill?: string; ok?: boolean } = {}): Array<Record<string, unknown>> {
    const limit = Math.max(1, Math.min(200, options.limit ?? 20));
    const where: string[] = [];
    const params: unknown[] = [];
    if (options.skill) { where.push('skill = ?'); params.push(options.skill); }
    if (options.ok !== undefined) { where.push('ok = ?'); params.push(options.ok ? 1 : 0); }
    const sql = `SELECT id, ts, job_id, skill, version, ok, duration_ms, failure_reason, error, coverage_json, params_json, result_json, interrupted, status FROM skill_runs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`;
    const rows = this.db.prepare(sql).all(...params, limit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: row.id,
      ts: row.ts,
      job_id: row.job_id,
      skill: row.skill,
      version: row.version,
      ok: Boolean(row.ok),
      duration_ms: row.duration_ms,
      failure_reason: row.failure_reason,
      error: row.error,
      coverage: parseJsonSafe(row.coverage_json) ?? [],
      interrupted: Boolean(row.interrupted),
      status: row.status,
    }));
  }

  getSkillStats(skill?: string): SkillStats[] {
    const rows = skill
      ? this.db.prepare(`
          SELECT skill, COUNT(*) AS runs, SUM(ok) AS successes, AVG(duration_ms) AS avg_duration_ms, MAX(ts) AS last_run_at
          FROM skill_runs WHERE skill = ? GROUP BY skill
        `).all(skill)
      : this.db.prepare(`
          SELECT skill, COUNT(*) AS runs, SUM(ok) AS successes, AVG(duration_ms) AS avg_duration_ms, MAX(ts) AS last_run_at
          FROM skill_runs GROUP BY skill ORDER BY runs DESC, skill ASC
        `).all();
    const reasonRows = skill
      ? this.db.prepare(`SELECT skill, COALESCE(failure_reason, 'unknown') AS reason, COUNT(*) AS count FROM skill_runs WHERE skill = ? AND ok = 0 GROUP BY skill, reason`).all(skill)
      : this.db.prepare(`SELECT skill, COALESCE(failure_reason, 'unknown') AS reason, COUNT(*) AS count FROM skill_runs WHERE ok = 0 GROUP BY skill, reason`).all();
    const reasons = new Map<string, Record<string, number>>();
    for (const row of reasonRows as Array<{ skill: string; reason: string; count: number }>) {
      const bucket = reasons.get(row.skill) ?? {};
      bucket[row.reason] = row.count;
      reasons.set(row.skill, bucket);
    }
    return (rows as Array<{ skill: string; runs: number; successes: number; avg_duration_ms: number; last_run_at: string | null }>).map((row) => ({
      skill: row.skill,
      runs: Number(row.runs),
      successes: Number(row.successes ?? 0),
      failures: Number(row.runs) - Number(row.successes ?? 0),
      success_rate: row.runs > 0 ? Math.round((Number(row.successes ?? 0) / Number(row.runs)) * 1000) / 1000 : 0,
      avg_duration_ms: Math.round(Number(row.avg_duration_ms ?? 0)),
      last_run_at: row.last_run_at,
      failure_reasons: reasons.get(row.skill) ?? {},
    }));
  }

  getSkillRunCount(skill: string): number {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM skill_runs WHERE skill = ?').get(skill) as { count: number };
    return Number(row.count);
  }

  getTotalSkillRuns(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM skill_runs').get() as { count: number };
    return Number(row.count);
  }

  /** Union of function-coverage ids over the latest `limit` runs (or all runs). */
  getCoveredFunctionIds(skill: string, limit?: number): Set<string> {
    const rows = limit
      ? this.db.prepare('SELECT coverage_json FROM skill_runs WHERE skill = ? ORDER BY id DESC LIMIT ?').all(skill, limit) as Array<{ coverage_json: string }>
      : this.db.prepare('SELECT coverage_json FROM skill_runs WHERE skill = ? ORDER BY id DESC').all(skill) as Array<{ coverage_json: string }>;
    const covered = new Set<string>();
    for (const row of rows) {
      const ids = parseJsonSafe(row.coverage_json);
      if (Array.isArray(ids)) for (const id of ids) if (typeof id === 'string') covered.add(id);
    }
    return covered;
  }

  getCoveredFunctionIdsForVersion(skill: string, version: string): Set<string> {
    const rows = this.db.prepare('SELECT coverage_json FROM skill_runs WHERE skill = ? AND version = ? ORDER BY id DESC').all(skill, version) as Array<{ coverage_json: string }>;
    const covered = new Set<string>();
    for (const row of rows) {
      const ids = parseJsonSafe(row.coverage_json);
      if (Array.isArray(ids)) for (const id of ids) if (typeof id === 'string') covered.add(id);
    }
    return covered;
  }

  getSkillVersionRunCount(skill: string, version: string): number {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM skill_runs WHERE skill = ? AND version = ?').get(skill, version) as { count: number };
    return Number(row.count);
  }

  getVersionStats(skill: string, version: string): { runs: number; successes: number; success_rate: number; avg_duration_ms: number } | null {
    const row = this.db.prepare(`
      SELECT COUNT(*) AS runs, SUM(ok) AS successes, AVG(duration_ms) AS avg_duration_ms
      FROM skill_runs WHERE skill = ? AND version = ?
    `).get(skill, version) as { runs: number; successes: number | null; avg_duration_ms: number | null };
    if (!row || Number(row.runs) === 0) return null;
    const runs = Number(row.runs);
    const successes = Number(row.successes ?? 0);
    return { runs, successes, success_rate: successes / runs, avg_duration_ms: Math.round(Number(row.avg_duration_ms ?? 0)) };
  }

  getRecentRuns(skill: string, limit: number): Array<{ ok: boolean; duration_ms: number; failure_reason: string | null; version: string; coverage: string[] }> {
    const rows = this.db.prepare('SELECT ok, duration_ms, failure_reason, version, coverage_json FROM skill_runs WHERE skill = ? ORDER BY id DESC LIMIT ?').all(skill, limit) as Array<{ ok: number; duration_ms: number; failure_reason: string | null; version: string; coverage_json: string }>;
    return rows.map((row) => ({
      ok: Boolean(row.ok),
      duration_ms: row.duration_ms,
      failure_reason: row.failure_reason,
      version: row.version,
      coverage: (parseJsonSafe(row.coverage_json) as string[] | null) ?? [],
    }));
  }

  getVersionRuns(skill: string, version: string, limit: number): Array<{ ok: boolean; duration_ms: number; failure_reason: string | null; status: string }> {
    const rows = this.db.prepare('SELECT ok, duration_ms, failure_reason, status FROM skill_runs WHERE skill = ? AND version = ? ORDER BY id DESC LIMIT ?').all(skill, version, limit) as Array<{ ok: number; duration_ms: number; failure_reason: string | null; status: string }>;
    return rows.map((row) => ({ ok: Boolean(row.ok), duration_ms: row.duration_ms, failure_reason: row.failure_reason, status: row.status }));
  }

  getPreviousVersionStatsBefore(skill: string, versionPrefixOrCommit: string): { runs: number; successes: number; success_rate: number; avg_duration_ms: number } | null {
    // Rows recorded before the first row of the new version; used for auto-rollback baselines.
    const first = this.db.prepare('SELECT MIN(id) AS min_id FROM skill_runs WHERE skill = ? AND version = ?').get(skill, versionPrefixOrCommit) as { min_id: number | null };
    if (!first || first.min_id === null) return null;
    const row = this.db.prepare(`
      SELECT COUNT(*) AS runs, SUM(ok) AS successes, AVG(duration_ms) AS avg_duration_ms
      FROM skill_runs WHERE skill = ? AND id < ?
    `).get(skill, first.min_id) as { runs: number; successes: number | null; avg_duration_ms: number | null };
    if (!row || Number(row.runs) === 0) return null;
    return {
      runs: Number(row.runs),
      successes: Number(row.successes ?? 0),
      success_rate: Number(row.successes ?? 0) / Number(row.runs),
      avg_duration_ms: Number(row.avg_duration_ms ?? 0),
    };
  }

  getVersionFirstRunId(skill: string, versionPrefixOrCommit: string): number | null {
    const row = this.db.prepare('SELECT MIN(id) AS min_id FROM skill_runs WHERE skill = ? AND version = ?').get(skill, versionPrefixOrCommit) as { min_id: number | null };
    return row?.min_id ?? null;
  }

  getStatsBeforeId(skill: string, beforeId: number): { runs: number; successes: number; avg_duration_ms: number } | null {
    const row = this.db.prepare('SELECT COUNT(*) AS runs, SUM(ok) AS successes, AVG(duration_ms) AS avg_duration_ms FROM skill_runs WHERE skill = ? AND id < ?').get(skill, beforeId) as { runs: number; successes: number | null; avg_duration_ms: number | null };
    if (!row || Number(row.runs) === 0) return null;
    return { runs: Number(row.runs), successes: Number(row.successes ?? 0), avg_duration_ms: Number(row.avg_duration_ms ?? 0) };
  }

  getToolSequenceRows(): TraceSequenceRow[] {
    return this.db.prepare('SELECT session_id, tool, args_json, ts FROM tool_calls ORDER BY id ASC').all() as TraceSequenceRow[];
  }

  getToolStats(): Array<{ tool: string; calls: number; failures: number; success_rate: number; avg_duration_ms: number }> {
    const rows = this.db.prepare(`
      SELECT tool, COUNT(*) AS calls, SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS failures, AVG(duration_ms) AS avg_duration_ms
      FROM tool_calls GROUP BY tool ORDER BY calls DESC, tool ASC
    `).all() as Array<{ tool: string; calls: number; failures: number; avg_duration_ms: number }>;
    return rows.map((row) => ({
      tool: row.tool,
      calls: Number(row.calls),
      failures: Number(row.failures ?? 0),
      success_rate: row.calls > 0 ? Math.round(((row.calls - Number(row.failures ?? 0)) / row.calls) * 1000) / 1000 : 0,
      avg_duration_ms: Math.round(Number(row.avg_duration_ms ?? 0)),
    }));
  }

  getTotalToolCalls(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM tool_calls').get() as { count: number };
    return Number(row.count);
  }
}

function parseJsonSafe(value: unknown): unknown {
  if (typeof value !== 'string') return value ?? null;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}
