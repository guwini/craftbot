import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { resolvePath } from './util/fs.js';

const ServerSchema = z.object({
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535),
  username: z.string().min(1).max(32),
  version: z.string().min(1),
  auto_connect: z.boolean(),
});

const HumanizeSchema = z.object({
  enabled: z.boolean(),
  reaction_delay_ms: z.number().int().min(0).max(10000),
  action_delay_ms: z.number().int().min(0).max(10000),
  container_delay_ms: z.number().int().min(0).max(10000),
  max_yaw_speed_deg_per_sec: z.number().min(10).max(3600),
  max_pitch_speed_deg_per_sec: z.number().min(10).max(3600),
  attack_cooldown_ms: z.number().int().min(0).max(5000),
});

const LimitsSchema = z.object({
  max_steps: z.number().int().min(1).max(100000),
  job_timeout_ms: z.number().int().min(1000).max(3600000),
  no_progress_seconds: z.number().int().min(5).max(3600),
  max_reach: z.number().min(1).max(6),
  entity_reach: z.number().min(1).max(6),
  max_wait_ms: z.number().int().min(100).max(600000),
  chat_length: z.number().int().min(1).max(256),
  max_scan_radius: z.number().min(1).max(128),
});

const ScreenshotSchema = z.object({
  enabled: z.boolean(),
  max_per_session: z.number().int().min(0).max(100),
  chrome_path: z.string(),
  width: z.number().int().min(64).max(4096),
  height: z.number().int().min(64).max(4096),
  view_distance: z.number().int().min(1).max(12),
  port: z.number().int().min(1000).max(60000),
});

const PerceptionSchema = z.object({
  mode: z.enum(['strict', 'standard', 'lenient']),
  horizontal_fov_deg: z.number().min(10).max(360),
  vertical_fov_deg: z.number().min(10).max(180),
  near_radius: z.number().min(0).max(10),
  block_view_distance: z.number().min(2).max(64),
  entity_view_distance: z.number().min(2).max(128),
  max_visible_cells: z.number().int().min(100).max(500000),
  refresh_ms: z.number().int().min(100).max(60000),
  memory_half_life_s: z.number().min(1).max(86400),
  screenshot: ScreenshotSchema,
});

const EventsSchema = z.object({
  max_queue: z.number().int().min(10).max(100000),
  wait_default_ms: z.number().int().min(0).max(55000),
  wait_max_ms: z.number().int().min(0).max(55000),
  notifications: z.boolean(),
});

const WatchersSchema = z.object({
  tick_ms: z.number().int().min(100).max(10000),
  default_cooldown_ms: z.number().int().min(0).max(600000),
});

const LibrarySchema = z.object({
  alias_ttl_days: z.number().min(0).max(3650),
  curator_change_budget: z.number().int().min(0).max(1000),
  auto_rollback: z.object({
    enabled: z.boolean(),
    runs: z.number().int().min(1).max(20),
  }),
  analysis: z.object({
    min_support: z.number().int().min(1).max(100),
    ngram_min_len: z.number().int().min(2).max(10),
    ngram_max_len: z.number().int().min(2).max(12),
    min_real_uses: z.number().int().min(1).max(1000),
    flaky_window: z.number().int().min(3).max(200),
    similarity_threshold: z.number().min(0.3).max(1),
  }),
});

const AgentSchema = z.object({
  role: z.enum(['player', 'curator', 'all']),
});

export const ConfigSchema = z.object({
  server: ServerSchema,
  agent: AgentSchema,
  data_dir: z.string().min(1),
  humanize: HumanizeSchema,
  limits: LimitsSchema,
  perception: PerceptionSchema,
  events: EventsSchema,
  watchers: WatchersSchema,
  library: LibrarySchema,
});

export type AppConfig = z.infer<typeof ConfigSchema>;
export type AgentRole = AppConfig['agent']['role'];
export type PerceptionMode = AppConfig['perception']['mode'];

// Pinned to the newest version with complete data and protocol support.
// 26.4 uses pinned open-PR builds; see DECISIONS.md.
export const DEFAULT_MINECRAFT_VERSION = '26.4';

export const DEFAULT_CONFIG: AppConfig = {
  server: {
    host: 'localhost',
    port: 25565,
    username: 'CraftBot',
    version: DEFAULT_MINECRAFT_VERSION,
    auto_connect: false,
  },
  agent: {
    role: 'player',
  },
  data_dir: '~/.craftbot',
  humanize: {
    enabled: true,
    reaction_delay_ms: 180,
    action_delay_ms: 120,
    container_delay_ms: 120,
    max_yaw_speed_deg_per_sec: 240,
    max_pitch_speed_deg_per_sec: 180,
    attack_cooldown_ms: 650,
  },
  limits: {
    max_steps: 400,
    job_timeout_ms: 180000,
    no_progress_seconds: 30,
    max_reach: 4.5,
    entity_reach: 3.5,
    max_wait_ms: 60000,
    chat_length: 256,
    max_scan_radius: 48,
  },
  perception: {
    mode: 'standard',
    horizontal_fov_deg: 110,
    vertical_fov_deg: 80,
    near_radius: 2.5,
    block_view_distance: 32,
    entity_view_distance: 48,
    max_visible_cells: 24000,
    refresh_ms: 750,
    memory_half_life_s: 300,
    screenshot: {
      enabled: false,
      max_per_session: 4,
      chrome_path: '',
      width: 1024,
      height: 576,
      view_distance: 4,
      port: 3199,
    },
  },
  events: {
    max_queue: 500,
    wait_default_ms: 25000,
    wait_max_ms: 55000,
    notifications: true,
  },
  watchers: {
    tick_ms: 500,
    default_cooldown_ms: 3000,
  },
  library: {
    alias_ttl_days: 30,
    curator_change_budget: 5,
    auto_rollback: {
      enabled: true,
      runs: 3,
    },
    analysis: {
      min_support: 2,
      ngram_min_len: 2,
      ngram_max_len: 5,
      min_real_uses: 5,
      flaky_window: 10,
      similarity_threshold: 0.8,
    },
  },
};

type Plain = Record<string, unknown>;

function isPlainObject(value: unknown): value is Plain {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function deepMerge<T>(base: T, override: unknown): T {
  if (!isPlainObject(base) || !isPlainObject(override)) {
    return (override === undefined ? base : override) as T;
  }
  const out: Plain = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    const current = out[key];
    out[key] = isPlainObject(current) && isPlainObject(value) ? deepMerge(current, value) : value;
  }
  return out as T;
}

function parseArgs(argv: string[]): { configPath?: string } {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--config' && argv[i + 1]) return { configPath: argv[i + 1] };
    if (arg.startsWith('--config=')) return { configPath: arg.slice('--config='.length) };
  }
  return {};
}

export interface LoadedConfig {
  config: AppConfig;
  configPath: string | null;
  dataDir: string;
  libraryDir: string;
  tracesDir: string;
  builtinDir: string;
  worldsDir: string;
  seedDir: string;
  repoRoot: string;
}

export function findRepoRoot(): string {
  // dist/config.js -> repo root is one level up. src/config.ts under vite/tsx
  // resolves the same way.
  const here = path.dirname(new URL(import.meta.url).pathname);
  return path.resolve(here, '..');
}

export function loadConfig(options: { argv?: string[]; env?: NodeJS.ProcessEnv; cwd?: string } = {}): LoadedConfig {
  const argv = options.argv ?? process.argv.slice(2);
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const args = parseArgs(argv);

  let configPath: string | null = null;
  if (args.configPath) {
    configPath = resolvePath(args.configPath, cwd);
    if (!fs.existsSync(configPath)) {
      throw new Error(`Config file not found: ${configPath}`);
    }
  } else if (env.MC_AGENT_CONFIG) {
    configPath = resolvePath(env.MC_AGENT_CONFIG, cwd);
    if (!fs.existsSync(configPath)) {
      throw new Error(`Config file not found: ${configPath}`);
    }
  } else {
    const local = path.join(cwd, 'config.json');
    if (fs.existsSync(local)) configPath = local;
  }

  let fileConfig: Plain = {};
  if (configPath) {
    fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Plain;
  }

  const merged = deepMerge(DEFAULT_CONFIG, fileConfig) as Plain;

  // Environment overrides. These are precedence: env > config file > defaults.
  if (env.MC_AGENT_HOME) merged.data_dir = env.MC_AGENT_HOME;
  if (env.MC_AGENT_ROLE) merged.agent = { ...(merged.agent as Plain), role: env.MC_AGENT_ROLE };
  if (env.MC_AGENT_PROFILE) merged.perception = { ...(merged.perception as Plain), mode: env.MC_AGENT_PROFILE };
  if (env.MC_AGENT_SERVER_HOST) merged.server = { ...(merged.server as Plain), host: env.MC_AGENT_SERVER_HOST };
  if (env.MC_AGENT_SERVER_PORT) merged.server = { ...(merged.server as Plain), port: Number(env.MC_AGENT_SERVER_PORT) };
  if (env.MC_AGENT_USERNAME) merged.server = { ...(merged.server as Plain), username: env.MC_AGENT_USERNAME };
  if (env.MC_AGENT_VERSION) merged.server = { ...(merged.server as Plain), version: env.MC_AGENT_VERSION };
  if (env.MC_AGENT_SCREENSHOT !== undefined) {
    const enabled = /^(1|true|yes|on)$/i.test(env.MC_AGENT_SCREENSHOT);
    const perception = merged.perception as Plain;
    merged.perception = { ...perception, screenshot: { ...(perception.screenshot as Plain), enabled } };
  }

  const parsed = ConfigSchema.safeParse(merged);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
    throw new Error(`Invalid config: ${issues}`);
  }
  const config = parsed.data;

  const repoRoot = findRepoRoot();
  const dataDir = resolvePath(config.data_dir, cwd);
  const libraryDir = path.join(dataDir, 'library');
  const tracesDir = path.join(dataDir, 'traces');
  const builtinDir = path.join(dataDir, 'builtin');
  const worldsDir = path.join(dataDir, 'worlds');
  const seedDir = path.join(repoRoot, 'seed', 'library');

  return { config, configPath, dataDir, libraryDir, tracesDir, builtinDir, worldsDir, seedDir, repoRoot };
}
