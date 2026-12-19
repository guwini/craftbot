export interface TraceSequenceRow {
  session_id: string;
  tool: string;
  args_json: string | null;
  ts: number | string;
}

export interface Ngram {
  tokens: string[];
  length: number;
  support: number;
}

export interface NgramOptions {
  minLength: number;
  maxLength: number;
  minSupport: number;
}

/** Polling/meta tools are excluded from workflow mining. */
const EXCLUDED_TOOLS = new Set([
  'events_wait',
  'jobs_status',
  'maintenance_report',
  'traces_recent',
  'traces_stats',
  'skills_list',
  'skills_read',
  'skills_search',
  'skills_history',
  'watchers_list',
]);

const KEPT_ARG_KEYS = new Set(['action', 'kind', 'type', 'purpose', 'scope', 'item', 'block', 'name', 'status']);
const VOLATILE_VALUE_PATTERN = /^(blk_|mob_|job_|n_|g_)[a-z0-9]+$/i;

function normalizeValue(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase();
    if (!trimmed || trimmed.length > 24) return null;
    if (VOLATILE_VALUE_PATTERN.test(trimmed)) return '#handle';
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) return '#';
    return trimmed.replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || null;
  }
  if (typeof value === 'number') return '#';
  if (typeof value === 'boolean') return String(value);
  return null;
}

/** Normalize one tool call into a stable token (volatile args and coordinates are dropped). */
export function normalizeToolCall(tool: string, args: unknown): string {
  const record = args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
  const parts: string[] = [];
  for (const key of [...KEPT_ARG_KEYS].sort()) {
    if (!(key in record)) continue;
    const value = normalizeValue(record[key]);
    if (value !== null) parts.push(`${key}=${value}`);
  }
  return parts.length > 0 ? `${tool}(${parts.join(',')})` : tool;
}

export function parseArgsJson(argsJson: string | null): unknown {
  if (!argsJson) return {};
  try {
    return JSON.parse(argsJson);
  } catch {
    return {};
  }
}

function toMillis(ts: number | string): number {
  return typeof ts === 'number' ? ts : Date.parse(ts);
}

/**
 * Group tool calls into per-session token sequences. A gap longer than
 * gapMs starts a new sequence. Polling/meta tools are skipped.
 */
export function buildToolSequences(rows: TraceSequenceRow[], gapMs = 5 * 60 * 1000): string[][] {
  const sorted = [...rows].sort((a, b) => toMillis(a.ts) - toMillis(b.ts));
  const sequences: string[][] = [];
  let current: string[] = [];
  let session = '';
  let lastTs = 0;
  const flush = (): void => {
    if (current.length > 0) sequences.push(current);
    current = [];
  };
  for (const row of sorted) {
    if (EXCLUDED_TOOLS.has(row.tool) || row.tool.startsWith('skills_') || row.tool.startsWith('traces_') || row.tool.startsWith('memory_')) continue;
    const ts = toMillis(row.ts);
    if (!Number.isFinite(ts)) continue;
    if (row.session_id !== session || (lastTs > 0 && ts - lastTs > gapMs)) {
      flush();
      session = row.session_id;
    }
    current.push(normalizeToolCall(row.tool, parseArgsJson(row.args_json)));
    lastTs = ts;
  }
  flush();
  return sequences;
}

/**
 * Mine contiguous n-grams of lengths [minLength, maxLength] with support >=
 * minSupport. Shorter n-grams fully contained in a kept longer n-gram with at
 * least the same support are suppressed so results stay concrete.
 */
export function mineNgrams(sequences: string[][], options: NgramOptions): Ngram[] {
  const minLen = Math.max(1, options.minLength);
  const maxLen = Math.max(minLen, options.maxLength);
  const counts = new Map<string, Ngram>();
  for (const seq of sequences) {
    for (let n = minLen; n <= Math.min(maxLen, seq.length); n += 1) {
      for (let i = 0; i + n <= seq.length; i += 1) {
        const tokens = seq.slice(i, i + n);
        const key = tokens.join('\u001f');
        const existing = counts.get(key);
        if (existing) existing.support += 1;
        else counts.set(key, { tokens, length: n, support: 1 });
      }
    }
  }
  const candidates = [...counts.values()].filter((g) => g.support >= options.minSupport);
  candidates.sort((a, b) => b.length - a.length || b.support - a.support || a.tokens.join('\u001f').localeCompare(b.tokens.join('\u001f')));
  const kept: Ngram[] = [];
  for (const candidate of candidates) {
    const contained = kept.some((longer) => {
      if (longer.length <= candidate.length || longer.support < candidate.support) return false;
      for (let start = 0; start + candidate.length <= longer.length; start += 1) {
        let match = true;
        for (let k = 0; k < candidate.length; k += 1) {
          if (longer.tokens[start + k] !== candidate.tokens[k]) {
            match = false;
            break;
          }
        }
        if (match) return true;
      }
      return false;
    });
    if (!contained) kept.push(candidate);
  }
  kept.sort((a, b) => b.support - a.support || b.length - a.length || a.tokens.join('\u001f').localeCompare(b.tokens.join('\u001f')));
  return kept;
}
