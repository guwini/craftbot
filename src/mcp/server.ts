import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { PlayerApi } from '../actions/playerApi.js';
import type { AgentRole, AppConfig, LoadedConfig } from '../config.js';
import { logger } from '../logger.js';
import { buildMaintenanceReport } from '../library/analysis/maintenance.js';
import { SkillCatalog } from '../library/catalog.js';
import { EditPipeline } from '../library/editPipeline.js';
import { LibraryStore, type DraftKind } from '../library/repo.js';
import { SkillTestRunner } from '../library/testRunner.js';
import { WorldMemory } from '../memory/worldMemory.js';
import { ObservedMap } from '../perception/observedMap.js';
import { roleAllows, TOOL_ROLES } from '../perception/profile.js';
import { PerceptionService } from '../perception/service.js';
import { BotManager } from '../runtime/botManager.js';
import { EventBus, type CraftEvent } from '../runtime/events.js';
import { JobManager } from '../runtime/jobs.js';
import { SandboxRunner } from '../runtime/sandbox.js';
import { ScreenshotService } from '../runtime/screenshotService.js';
import { TraceLog } from '../runtime/traceLog.js';
import { WatcherEngine } from '../runtime/watchers.js';
import { errorMessage } from '../util/errors.js';
import { ensureDir } from '../util/fs.js';
import { uniqueId } from '../util/ids.js';
import type { Vec3Like } from '../util/geometry.js';

type ToolOutcome = Record<string, unknown>;

interface McpToolResult {
  content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>;
  isError?: boolean;
  [key: string]: unknown;
}

interface ToolDef {
  name: string;
  title: string;
  description: string;
  schema: Record<string, z.ZodType>;
  handler: (args: Record<string, unknown>) => Promise<ToolOutcome>;
}

export interface CraftbotRuntime {
  loaded: LoadedConfig;
  config: AppConfig;
  role: AgentRole;
  sessionId: string;
  store: LibraryStore;
  traces: TraceLog;
  observed: ObservedMap;
  memory: WorldMemory;
  events: EventBus;
  perception: PerceptionService;
  api: PlayerApi;
  bot: BotManager;
  watchers: WatcherEngine;
  screenshot: ScreenshotService;
  pipeline: EditPipeline;
  catalog: SkillCatalog;
  jobs: JobManager;
  close: () => Promise<void>;
}

function serverId(host: string, port: number): string {
  const raw = `${host}_${port}`.toLowerCase().replace(/[^a-z0-9_.-]+/g, '_').replace(/^_+|_+$/g, '');
  return raw.slice(0, 80) || 'server';
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function strictStrip(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(strictStrip);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (key === 'position' || key === 'coordinates') continue;
      out[key] = strictStrip(val);
    }
    return out;
  }
  return value;
}

function contentFor(outcome: ToolOutcome): McpToolResult {
  if (typeof outcome.base64 === 'string' && typeof outcome.mime_type === 'string') {
    const { base64, ...rest } = outcome;
    return {
      content: [
        { type: 'image', data: base64, mimeType: String(rest.mime_type) },
        { type: 'text', text: JSON.stringify({ ...rest, image_omitted_from_text: true }, null, 2) },
      ],
    };
  }
  return { content: [{ type: 'text', text: JSON.stringify(outcome, null, 2) }] };
}

export async function createRuntime(loaded: LoadedConfig): Promise<CraftbotRuntime> {
  const config = loaded.config;
  const role: AgentRole = config.agent.role;
  const sessionId = uniqueId('sess');

  await ensureDir(loaded.libraryDir);
  await ensureDir(loaded.tracesDir);
  await ensureDir(loaded.worldsDir);
  await ensureDir(loaded.builtinDir);

  const store = new LibraryStore({
    libraryDir: loaded.libraryDir,
    seedDir: loaded.seedDir,
    builtinDir: loaded.builtinDir,
    repoBuiltinDir: path.join(loaded.repoRoot, 'builtin'),
    aliasTtlDays: config.library.alias_ttl_days,
  });
  await store.init();

  const worldId = serverId(config.server.host, config.server.port);
  const worldDir = path.join(loaded.worldsDir, worldId);
  await ensureDir(worldDir);
  const memory = new WorldMemory({ worldDir, libraryDir: loaded.libraryDir });
  await memory.init();
  const observed = new ObservedMap({
    dbPath: path.join(worldDir, 'map.db'),
    memoryHalfLifeSeconds: config.perception.memory_half_life_s,
  });
  const traces = new TraceLog(path.join(loaded.tracesDir, 'traces.db'));
  const events = new EventBus(config.events.max_queue);

  let botManager: BotManager | null = null;
  const getBot = () => botManager?.getBot() ?? null;
  const isConnected = () => botManager?.isConnected() ?? false;
  const perception = new PerceptionService(config, getBot, isConnected, observed, memory, events);
  botManager = new BotManager(config, events, perception);
  const bot = botManager;
  const api = new PlayerApi(config, getBot, isConnected, perception, memory, events);
  const watchers = new WatcherEngine(config, store, perception, api, events);
  await watchers.init();
  const sandbox = new SandboxRunner();
  const testRunner = new SkillTestRunner(sandbox, { libraryDir: loaded.libraryDir, builtinDir: loaded.builtinDir });
  const pipeline = new EditPipeline(store, testRunner, traces, config, events);
  const catalog = new SkillCatalog({ store, traces });
  const jobs = new JobManager({
    config,
    store,
    sandbox,
    pipeline,
    traces,
    events,
    api,
    perception,
    watchers,
    isConnected,
    builtinDir: loaded.builtinDir,
    libraryDir: loaded.libraryDir,
  });
  watchers.setJobInterruptHandler((jobId, payload) => jobs.interruptJob(jobId, payload));
  const screenshot = new ScreenshotService({ config, getBot, isConnected });

  bot.setDisconnectHook(() => {
    screenshot.onBotDisconnected();
    const interrupted = jobs.interruptAll('bot_disconnected', 'The bot disconnected while the job was running.');
    if (interrupted.length > 0) logger.info('Interrupted jobs after disconnect', { job_ids: interrupted });
  });

  watchers.start();
  bot.start();

  const close = async (): Promise<void> => {
    watchers.stop();
    bot.stop();
    jobs.interruptAll('shutdown', 'Server is shutting down.');
    screenshot.onBotDisconnected();
    try {
      if (bot.getBot()) await bot.disconnect();
    } catch {
      // ignore
    }
    events.close();
    try {
      observed.close();
    } catch {
      // ignore
    }
    try {
      traces.close();
    } catch {
      // ignore
    }
  };

  return {
    loaded,
    config,
    role,
    sessionId,
    store,
    traces,
    observed,
    memory,
    events,
    perception,
    api,
    bot,
    watchers,
    screenshot,
    pipeline,
    catalog,
    jobs,
    close,
  };
}

export function createMcpServer(runtime: CraftbotRuntime): McpServer {
  const { loaded, role, config, sessionId } = runtime;
  const server = new McpServer({ name: 'craftbot', version: '0.1.0' });
  let transportConnected = false;

  if (config.events.notifications) {
    runtime.events.setNotificationSink((event: CraftEvent) => {
      if (!transportConnected) return;
      try {
        const low = server.server as unknown as { notification: (n: unknown) => Promise<void> };
        const pending = low.notification({ method: 'notifications/craftbot/event', params: event });
        if (pending && typeof pending.catch === 'function') {
          pending.catch((error: unknown) => logger.debug('Event notification failed', errorMessage(error)));
        }
      } catch (error) {
        logger.debug('Event notification failed', errorMessage(error));
      }
    });
  }

  const runTool = async (name: string, args: Record<string, unknown>, handler: () => Promise<ToolOutcome>): Promise<McpToolResult> => {
    const started = Date.now();
    const toolRole = TOOL_ROLES[name];
    if (!toolRole || !roleAllows(role, toolRole)) {
      return contentFor({ ok: false, reason: 'role_forbidden', tool: name, role, required_role: toolRole ?? 'unknown' });
    }
    let outcome: ToolOutcome;
    try {
      outcome = await handler();
    } catch (error) {
      const message = errorMessage(error);
      logger.error('Tool handler failed', { tool: name, error: message });
      outcome = { ok: false, reason: 'internal_error', error: message };
    }
    const duration = Date.now() - started;
    try {
      const traceable: Record<string, unknown> = { ...outcome };
      delete traceable.base64;
      const jobId = typeof outcome.job_id === 'string' ? outcome.job_id : null;
      const skillName = typeof args.name === 'string' && name.startsWith('skills_') ? args.name : null;
      const version = typeof outcome.version === 'string' ? outcome.version : null;
      runtime.traces.recordToolCall({
        session_id: sessionId,
        role,
        tool: name,
        args,
        result: traceable,
        ok: outcome.ok !== false,
        duration_ms: duration,
        job_id: jobId,
        skill: skillName,
        version,
      });
    } catch (error) {
      logger.debug('Failed to record tool call trace', errorMessage(error));
    }
    return contentFor(outcome);
  };

  const tools: ToolDef[] = [];
  const add = (def: ToolDef): void => {
    tools.push(def);
  };

  // ---------- Connection / runtime ----------

  add({
    name: 'bot_connect',
    title: 'Connect the bot',
    description: 'Connect the Mineflayer client to the configured Minecraft server as a normal non-op player. Returns connection status; also emits bot_connected / bot_error events.',
    schema: {},
    handler: async () => runtime.bot.connect(),
  });
  add({
    name: 'bot_disconnect',
    title: 'Disconnect the bot',
    description: 'Disconnect the bot from the Minecraft server and release the optional screenshot viewer.',
    schema: {},
    handler: async () => runtime.bot.disconnect(),
  });
  add({
    name: 'bot_status',
    title: 'Bot connection status',
    description: 'Show connection state, profile and role. Does not expose raw bot state.',
    schema: {},
    handler: async () => ({
      ...runtime.bot.status(),
      role,
      profile: config.perception.mode,
      screenshot: runtime.screenshot.status(),
    }),
  });

  // ---------- Perception ----------

  add({
    name: 'status',
    title: 'Player status',
    description: 'Always-available textual status: health, hunger, position/facing (profile-dependent), time, weather, held item, hotbar, armor, light, biome, and local footing cues (flat, step up, drop, wall, water, lava in 8 directions).',
    schema: {},
    handler: async () => runtime.api.invoke('status', {}),
  });
  add({
    name: 'look_around',
    title: 'Look around',
    description: 'Compact egocentric summary of a full 360-degree look sweep: nearby blocks (count, nearest distance/direction), entities with opaque handles, and footing cues. Turns through a full circle at a human pace in one reaction pause, refreshes the observed map in every direction, and ends facing the last sweep direction. Repeating it in the same block cell within 60 seconds returns the cached sweep with no_change=true and cached=true without turning again; pass refresh=true to force a new sweep. Use restore_view=true to turn back to the starting view.',
    schema: {
      restore_view: z.boolean().optional().describe('Turn back to the starting view after the sweep (default false; ends facing the last direction)'),
      refresh: z.boolean().optional().describe('Ignore the cached sweep and turn a full circle again (default false)'),
    },
    handler: async (args) => runtime.api.invoke('lookAround', { ...(args.restore_view === true ? { restore_view: true } : {}), ...(args.refresh === true ? { refresh: true } : {}) }),
  });
  add({
    name: 'scan',
    title: 'Scan observed map',
    description: 'Find blocks matching a name in the OBSERVED map within radius (never raw chunks). Look in a direction first to observe it. Returns up to 5 opaque block handles by default (set limit for more); truncated=true means more may exist. Entries with stale=true were last seen more than 60 seconds ago; inspect or look before walking to them.',
    schema: {
      name: z.string().describe('Block name or shorthand such as oak_log, iron_ore, log, ore, chest'),
      radius: z.number().optional().describe('Search radius in blocks (max from config limits.max_scan_radius)'),
      limit: z.number().optional().describe('Maximum results to return (default 5, max 80)'),
    },
    handler: async (args) => runtime.api.invoke('scan', { name: String(args.name ?? ''), ...(args.radius !== undefined ? { radius: args.radius } : {}), ...(args.limit !== undefined ? { limit: args.limit } : {}) }),
  });
  add({
    name: 'inspect',
    title: 'Inspect a block or entity',
    description: 'Inspect a block handle (blk_*) or entity handle (mob_*), or a position. If the target is not in view or not observed yet, turns toward it, refreshes the view, and checks again. Entities expose handles and last-sighting info.',
    schema: {
      target: z.any().describe('Opaque handle (blk_* or mob_*) or {x,y,z} position'),
    },
    handler: async (args) => runtime.api.invoke('inspect', { target: args.target }),
  });
  add({
    name: 'recall',
    title: 'Recall from memory',
    description: 'Search the observed map plus per-server memory (waypoints, containers, notes, goals). Observed-map blocks are limited to what the bot has actually seen. Returns up to 5 observed blocks by default (set limit for more).',
    schema: {
      query: z.string(),
      limit: z.number().optional().describe('Maximum observed blocks to return (default 5, max 20)'),
    },
    handler: async (args) => runtime.api.invoke('recall', { query: String(args.query ?? ''), ...(args.limit !== undefined ? { limit: args.limit } : {}) }),
  });
  add({
    name: 'inventory',
    title: 'Inventory',
    description: 'Show inventory contents, hotbar, armor, selected slot and held item. Other players inventories are never visible.',
    schema: {},
    handler: async () => runtime.api.invoke('inventory', {}),
  });
  add({
    name: 'screenshot',
    title: 'Budgeted screenshot',
    description: 'Optional auxiliary screenshot (disabled by default via perception.screenshot.enabled). Uses prismarine-viewer + headless Chrome when enabled and is capped per session. Text perception remains primary.',
    schema: {},
    handler: async () => runtime.screenshot.capture(),
  });

  // ---------- Events / jobs ----------

  add({
    name: 'events_wait',
    title: 'Wait for events',
    description: 'Primary event delivery: long-poll queued events (damage, hostile_entered_view, chat, item_picked_up, night_falling, hunger_low, inventory_full, death, sound, watcher_*, job_finished, job_interrupted, skill_auto_rolled_back, bot_*). Returns immediately if events are queued.',
    schema: {
      timeout: z.number().optional().describe('Milliseconds to wait (0 returns immediately; capped by config events.wait_max_ms)'),
    },
    handler: async (args) => {
      let timeout = Math.min(config.events.wait_default_ms, config.events.wait_max_ms, 55000);
      if (args.timeout !== undefined) {
        const requested = Number(args.timeout);
        if (!Number.isFinite(requested) || requested < 0) return { ok: false, reason: 'invalid_timeout' };
        timeout = Math.min(Math.floor(requested), config.events.wait_max_ms, 55000);
      }
      runtime.perception.refresh(false);
      const waited = await runtime.events.wait(timeout);
      return {
        ok: true,
        events: waited.events,
        timed_out: waited.timed_out,
        dropped_events: waited.dropped,
        hint: waited.events.length === 0
          ? 'No events yet. Call events_wait again with events longer or check jobs_status.'
          : 'Drain remaining events with events_wait(timeout=0).',
      };
    },
  });
  add({
    name: 'jobs_status',
    title: 'Job status',
    description: 'Get one job by id (status, result, failure reason, interrupt payload, coverage count, whether an auto-rollback fired) or list running/recent jobs.',
    schema: {
      job_id: z.string().optional(),
    },
    handler: async (args) => runtime.jobs.status(typeof args.job_id === 'string' && args.job_id ? args.job_id : undefined),
  });
  add({
    name: 'jobs_interrupt',
    title: 'Interrupt a job',
    description: 'Ask a running skill job to stop at its next Player API call or guard.check(). Throws Interrupt inside the sandbox and returns control with the reason.',
    schema: {
      job_id: z.string(),
      reason: z.string().optional(),
    },
    handler: async (args) => runtime.jobs.interrupt(String(args.job_id ?? ''), typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : 'agent_interrupt'),
  });

  // ---------- Watchers ----------

  add({
    name: 'watchers_list',
    title: 'List watchers',
    description: 'List background condition->action rules (library, session, and active auto watchers from skill @interrupts), available conditions and trusted built-ins.',
    schema: {},
    handler: async () => runtime.watchers.list(),
  });
  add({
    name: 'watchers_set',
    title: 'Configure watchers',
    description: 'Set, remove or clear JSON watcher rules. action=set with a rule {name, condition:{type,...}, actions:[{type:"interrupt_job"|"notify"|"run_builtin",...}], cooldown_ms?, persistent?}; persistent rules default true and are stored in library/watchers. action=remove name=...; action=clear scope="session"|"library"|"all". Conditions: hostile_in_view, health_low, hunger_low, inventory_full, night_falling, in_lava, drowning. Built-ins: eat, equip_best_tool.',
    schema: {
      action: z.enum(['set', 'remove', 'clear']).optional(),
      name: z.string().optional(),
      scope: z.enum(['session', 'library', 'all']).optional(),
      rule: z.record(z.string(), z.unknown()).optional(),
      condition: z.record(z.string(), z.unknown()).optional(),
      actions: z.array(z.record(z.string(), z.unknown())).optional(),
      cooldown_ms: z.number().optional(),
      persistent: z.boolean().optional(),
    },
    handler: async (args) => runtime.watchers.setRule({ rule: args.rule, action: args.action, name: args.name, scope: args.scope, rest: args }),
  });

  // ---------- Direct Player API actions ----------

  const actionDef = (name: string, method: string, title: string, description: string, schema: Record<string, z.ZodType>): void => {
    add({ name, title, description, schema, handler: async (args) => runtime.api.invoke(method, args) });
  };
  actionDef('move', 'move', 'Move controls', 'Hold movement controls for a short duration (human-paced). Args: forward/strafe (-1..1), jump, sprint, sneak, duration_ms (50..10000). Walking into a one-block step auto-jumps (auto_jumped=true) when jump is not set. Reports blocked=true, blocked_by, step_up and suggest when it does not travel as far as expected. Returns {ok, reason, state_delta, here}.', {
    forward: z.number().optional(), strafe: z.number().optional(), jump: z.boolean().optional(), sprint: z.boolean().optional(), sneak: z.boolean().optional(), duration_ms: z.number().optional(),
  });
  actionDef('look', 'look', 'Look at target or angles', 'Smoothly turn toward a target (block/entity handle or {x,y,z}) or to yaw_deg/pitch_deg (Minecraft angles: yaw 0 faces south, yaw 90 faces west, pitch positive looks down). Limited angular speed and reaction delay apply. Returns state_delta.', {
    target: z.any().optional(), yaw_deg: z.number().optional(), pitch_deg: z.number().optional(),
  });
  actionDef('dig', 'dig', 'Dig a block', 'Dig a block within reach and line of sight. If the block is out of reach or its line of sight is blocked, walks to a spot with reach and line of sight first (goto range 1) and retries; the result includes approach and walked_closer. Turns toward the block, mines the visible face, equips the best available tool, then looks down at the block base and picks up nearby drops with the pathfinder by default (pass collect=false to skip). If a drop is still on the ground, collect_note explains why. Server enforces dig time. Returns {ok, reason, state_delta, here}.', {
    target: z.any().describe('Block handle (blk_*) or {x,y,z}'),
    collect: z.boolean().optional().describe('Pick up nearby drops after digging (default true)'),
  });
  actionDef('place', 'place', 'Place a block', 'Place a block against a block face within reach. Picks a free, visible face automatically (prefers face when given), equips item by name when provided, turns toward the face, and verifies the block appeared. Args: target (handle or position), face? (top|bottom|north|south|east|west), item? (item name to equip).', {
    target: z.any(), face: z.string().optional(), item: z.string().optional(),
  });
  actionDef('use_item', 'useItem', 'Use an item', 'Use the held item or off-hand item (activate then deactivate), e.g. eat, shield, bonemeal. Equips item by name first when provided. Args: offhand?, item?.', {
    offhand: z.boolean().optional(), item: z.string().optional(),
  });
  actionDef('attack', 'attack', 'Attack entity', 'Attack an entity within entity reach by opaque handle (mob_*). Turns toward the target automatically, retries the last sighting when the target is remembered but not in view, and equips the best weapon if available. The target must be in line of sight. Human attack cooldown applies.', {
    handle: z.string(),
  });
  actionDef('select_hotbar', 'selectHotbar', 'Select hotbar slot', 'Select hotbar slot 1..9.', {
    slot: z.number(),
  });
  actionDef('chat', 'chat', 'Send chat', 'Send one line of public chat. Messages starting with "/" are forbidden and rejected: this is a normal non-op client and never runs server commands.', {
    message: z.string(),
  });
  actionDef('wait', 'wait', 'Wait', 'Wait in-game for a duration in milliseconds (interruptible; capped by limits.max_wait_ms).', {
    ms: z.number(),
  });
  actionDef('open_container', 'openContainer', 'Open container', 'Open a container block within reach (chest, barrel, furnace, shulker box, etc.). Turns toward it automatically. Returns slots and remembers last-seen contents.', {
    target: z.any(),
  });
  actionDef('window_click', 'windowClick', 'Click container slot', 'Click a slot in the open container window. Args: slot (0-based), button (0 left, 1 right), mode (0 normal, 1 shift-click).', {
    slot: z.number(), button: z.number().optional(), mode: z.number().optional(),
  });
  actionDef('close_container', 'closeContainer', 'Close container', 'Close the currently open container window and remember its contents.', {});
  actionDef('container_take', 'takeFromContainer', 'Take items from container', 'Shift-click items from the open container into the inventory (whole stacks). Opens target first when no window is open. Args: target? (handle or position), item? (name, default any), count? (stop after at least this many items).', {
    target: z.any().optional(), item: z.string().optional(), count: z.number().optional(),
  });
  actionDef('container_put', 'putToContainer', 'Put items into container', 'Shift-click items from the inventory into the open container (whole stacks). Opens target first when no window is open. Args: target?, item (name), count? (stop after at least this many items).', {
    target: z.any().optional(), item: z.string(), count: z.number().optional(),
  });
  actionDef('goto', 'goto', 'Walk to target', 'Pathfinder built-in tuned to avoid lava and big drops. Opens doors by default (open_doors=false to disable). Target must be a block/entity handle, a waypoint name, or a position that is in the observed map or can be seen after turning toward it. Follows moving entities and turns toward the target before walking and on arrival. For a block, walks to a walkable spot with line of sight and reach; tables, containers, and beds first try to stand next to the block. reached=true means within range; in_dig_reach=true means the block can be dug from here even if reached=false (within_requested_range says which). A block above you may need pillar_up. Allows a couple of stuck re-plans before failing. Returns {ok, reason, state_delta, here}.', {
    target: z.any(), range: z.number().optional(), open_doors: z.boolean().optional(),
  });
  actionDef('collect_drops', 'collectDrops', 'Collect nearby drops', 'Pick up dropped items within radius. Uses the pathfinder to walk around obstacles to a standing spot near each drop (not just a straight line), waits for pickup, and has a per-drop timeout. Skips drops it cannot reach and stops early when the inventory is full. Returns collected, skipped, skipped_targets, and a note.', {
    radius: z.number().optional(),
  });
  actionDef('eat', 'eat', 'Eat food', 'Eat best available food (or a specific item) when hunger is below full.', {
    item: z.string().optional(),
  });
  actionDef('equip_best_tool', 'equipBestTool', 'Equip best tool', 'Equip the best hotbar/inventory tool for a block (purpose=dig, block name) or best weapon (purpose=weapon).', {
    block: z.string().optional(), purpose: z.string().optional(),
  });
  actionDef('craft', 'craft', 'Craft item', 'Craft an item by name using the inventory 2x2 grid, or walk to an observed crafting table when the recipe needs one (turns toward the table automatically). Crafts one item at a time with a server window sync before and after each craft, clamps the count to the materials you have, recovers leftover items from the crafting grid, and reports real crafted, consumed, and left_in_grid counts. Args: item, count.', {
    item: z.string(), count: z.number().optional(),
  });
  actionDef('pillar_up', 'pillarUp', 'Build up with blocks', 'Build straight up by jumping and placing a block under your feet, one block at a time (1..8). Uses a full block from the inventory (dirt, cobblestone, planks, or the item you name). Use it to reach a block above you or climb out of a hole. Args: blocks?, item?.', {
    blocks: z.number().optional(), item: z.string().optional(),
  });
  actionDef('smelt', 'smelt', 'Smelt in furnace', 'Smelt/cook an item in an empty furnace, walking to an observed one when it is out of reach (turns toward it automatically); selects fuel from inventory and recovers leftover output, input, and fuel afterward. Args: item, count, fuel?.', {
    item: z.string(), count: z.number().optional(), fuel: z.string().optional(),
  });
  actionDef('sleep', 'sleep', 'Sleep in bed', 'Sleep in a bed within reach and line of sight at night or during thunder. Turns toward the bed automatically. Args: target?.', {
    target: z.any().optional(),
  });

  // ---------- Skills / edit pipeline ----------

  add({
    name: 'skills_run',
    title: 'Run a committed skill',
    description: 'Start a committed skill in the sandboxed worker. Returns a job id immediately; poll jobs_status or events_wait for job_finished/job_interrupted. Auto-registers watchers from the skill @interrupts header. Drafts must be tested and committed first.',
    schema: {
      name: z.string(),
      params: z.record(z.string(), z.unknown()).optional(),
    },
    handler: async (args) => runtime.jobs.runSkill(String(args.name ?? ''), args.params),
  });
  add({
    name: 'skills_list',
    title: 'List skills and helpers',
    description: 'List committed skills (description, params, @uses, @interrupts, usage stats, drafts, aliases) plus library helpers, aliases and pending drafts.',
    schema: {},
    handler: async () => runtime.catalog.list(),
  });
  add({
    name: 'skills_read',
    title: 'Read a skill',
    description: 'Read a skill source and doc header, stats, version, aliases, draft info and tests. Set draft=true to read the pending draft source instead of the committed file.',
    schema: {
      name: z.string(),
      draft: z.boolean().optional(),
    },
    handler: async (args) => runtime.catalog.read(String(args.name ?? ''), args.draft === true),
  });
  add({
    name: 'skills_search',
    title: 'Search skills',
    description: 'Search skill names, descriptions, @uses, @interrupts, aliases and source for keywords.',
    schema: {
      query: z.string(),
    },
    handler: async (args) => runtime.catalog.search(String(args.query ?? '')),
  });
  add({
    name: 'skills_write',
    title: 'Write a library draft',
    description: 'Create or replace a DRAFT (no commit yet). kind=skill (default) needs a doc header and default async function(api, params); kind=test writes the mocked test for skill `name`; kind=lib writes a helper. Runs the static gate immediately (syntax, docs, API allowlist, banned globals, no raw bot/client). The server decides every file path.',
    schema: {
      kind: z.enum(['skill', 'lib', 'test']).optional(),
      type: z.enum(['skill', 'lib', 'test']).optional().describe('Alias for kind'),
      name: z.string(),
      code: z.string(),
    },
    handler: async (args) => {
      const kind = (args.kind ?? args.type ?? 'skill') as 'skill' | 'lib' | 'test';
      return runtime.pipeline.writeDraft({ kind, name: String(args.name ?? ''), code: String(args.code ?? ''), role });
    },
  });
  add({
    name: 'skills_patch',
    title: 'Patch a library draft',
    description: 'Apply a literal find/replace patch to the current draft (or committed file, creating a draft). Runs the static gate. Args: kind/type (skill default), name, find, replace, all?.',
    schema: {
      kind: z.enum(['skill', 'lib', 'test']).optional(),
      type: z.enum(['skill', 'lib', 'test']).optional(),
      name: z.string(),
      find: z.string(),
      replace: z.string(),
      all: z.boolean().optional(),
    },
    handler: async (args) => {
      const kind = (args.kind ?? args.type ?? 'skill') as 'skill' | 'lib' | 'test';
      return runtime.pipeline.patchDraft({ kind, name: String(args.name ?? ''), find: String(args.find ?? ''), replace: String(args.replace ?? ''), all: args.all === true, role });
    },
  });
  add({
    name: 'skills_rename',
    title: 'Stage a skill rename',
    description: 'Stage renaming a committed skill to a new name. Commit moves the skill and its test, registers a forwarding alias in aliases.json with an expiry, and tags the previous version.',
    schema: {
      name: z.string(),
      new_name: z.string(),
    },
    handler: async (args) => runtime.pipeline.renameDraft({ name: String(args.name ?? ''), newName: String(args.new_name ?? ''), role }),
  });
  add({
    name: 'skills_delete',
    title: 'Stage a library delete',
    description: 'Stage deleting a skill (default; also removes its test), a lib helper (kind=lib), or a test (kind=test). Commit applies it; git keeps history recoverable. Dead-code removal rules apply.',
    schema: {
      name: z.string(),
      kind: z.enum(['skill', 'lib', 'test']).optional(),
      type: z.enum(['skill', 'lib', 'test']).optional(),
    },
    handler: async (args) => {
      const kind = (args.kind ?? args.type ?? 'skill') as 'skill' | 'lib' | 'test';
      return runtime.pipeline.deleteDraft({ name: String(args.name ?? ''), kind, role });
    },
  });
  add({
    name: 'skills_test',
    title: 'Run mocked sandbox tests for a draft',
    description: 'Run library/tests/<name>.test.js against the mocked Player API in the isolated sandbox, using any pending draft overlays. No Minecraft server is needed. Also checks the static gate.',
    schema: {
      name: z.string(),
    },
    handler: async (args) => runtime.pipeline.testSkill(String(args.name ?? '')),
  });
  add({
    name: 'skills_commit',
    title: 'Commit drafts to the library',
    description: 'Commit all pending drafts: validates the static gate, requires mocked tests for new/changed skills, runs them in the sandbox, checks aliases/conflicts, applies files to git main, tags previous skill versions, clears drafts, and arms regression auto-rollback. Curator commits count against the per-session budget.',
    schema: {
      message: z.string(),
    },
    handler: async (args) => runtime.pipeline.commit({ message: String(args.message ?? ''), role }),
  });
  add({
    name: 'skills_discard',
    title: 'Discard drafts',
    description: 'Discard pending drafts. Use all=true, or name (and optional kind skill|lib|test|rename|delete).',
    schema: {
      all: z.boolean().optional(),
      name: z.string().optional(),
      kind: z.enum(['skill', 'lib', 'test', 'rename', 'delete']).optional(),
    },
    handler: async (args) => {
      if (args.all !== true && args.name === undefined && args.kind === undefined) {
        return { ok: false, reason: 'missing_arguments', note: 'Pass all=true, or name and/or kind.' };
      }
      return runtime.pipeline.discardDrafts({
        all: args.all === true,
        ...(typeof args.name === 'string' ? { name: args.name } : {}),
        ...(typeof args.kind === 'string' ? { kind: args.kind as DraftKind } : {}),
      });
    },
  });
  add({
    name: 'skills_history',
    title: 'Skill commit history',
    description: 'Show git commit history for a skill (including rename history) with hashes, dates, messages and current version.',
    schema: {
      name: z.string(),
      limit: z.number().optional(),
    },
    handler: async (args) => runtime.pipeline.history(String(args.name ?? ''), typeof args.limit === 'number' ? args.limit : 20),
  });
  add({
    name: 'skills_rollback',
    title: 'Rollback a skill',
    description: 'Restore a skill (and its test) to a previous commit version, re-run static gate and mocked tests, commit the rollback, and tag the replaced version. Omit version to roll back to the immediately previous commit.',
    schema: {
      name: z.string(),
      version: z.string().optional(),
    },
    handler: async (args) => runtime.pipeline.rollback({ name: String(args.name ?? ''), ...(typeof args.version === 'string' && args.version ? { version: args.version } : {}), role }),
  });

  // ---------- Memory ----------

  add({
    name: 'memory_waypoints',
    title: 'Waypoints',
    description: 'Manage saved waypoints: action=list|get|set|delete. action=set can omit position to store the bot\'s current position. Strict profile hides coordinates in output.',
    schema: {
      action: z.enum(['list', 'get', 'set', 'delete']),
      name: z.string().optional(),
      position: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional(),
      note: z.string().optional(),
    },
    handler: async (args) => {
      let position = args.position as Vec3Like | undefined;
      if (args.action === 'set' && !position) {
        const snap = runtime.perception.conditionSnapshot();
        if (!snap.connected) return { ok: false, reason: 'not_connected', note: 'Provide position or connect first.' };
        position = snap.position;
      }
      const res = await runtime.memory.waypointTool({
        action: String(args.action),
        ...(typeof args.name === 'string' ? { name: args.name } : {}),
        ...(position ? { position } : {}),
        ...(typeof args.note === 'string' ? { note: args.note } : {}),
      });
      return (config.perception.mode === 'strict' ? strictStrip(res) : res) as Record<string, unknown>;
    },
  });
  add({
    name: 'memory_containers',
    title: 'Container memory',
    description: 'Remember container contents as last seen: action=list|get|set|delete by key. Opening a container updates this automatically. Strict profile hides coordinates in output.',
    schema: {
      action: z.enum(['list', 'get', 'set', 'delete']),
      key: z.string().optional(),
      dimension: z.string().optional(),
      position: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional(),
      items: z.array(z.object({ name: z.string(), count: z.number() })).optional(),
      note: z.string().optional(),
    },
    handler: async (args) => {
      const res = await runtime.memory.containerTool({
        action: String(args.action),
        ...(typeof args.key === 'string' ? { key: args.key } : {}),
        ...(typeof args.dimension === 'string' ? { dimension: args.dimension } : {}),
        ...(args.position ? { position: args.position as Vec3Like } : {}),
        ...(args.items ? { items: args.items as Array<{ name: string; count: number }> } : {}),
        ...(typeof args.note === 'string' ? { note: args.note } : {}),
      });
      return (config.perception.mode === 'strict' ? strictStrip(res) : res) as Record<string, unknown>;
    },
  });
  add({
    name: 'memory_notes',
    title: 'Notes and lessons',
    description: 'World-specific notes live in the world dir; universal lessons live in the library (for the Curator to distill into skills/prompts). action=list|search|add|delete; scope=world|universal.',
    schema: {
      action: z.enum(['list', 'search', 'add', 'delete']),
      scope: z.enum(['world', 'universal']).optional(),
      text: z.string().optional(),
      tags: z.array(z.string()).optional(),
      query: z.string().optional(),
      id: z.string().optional(),
    },
    handler: async (args) => runtime.memory.noteTool({
      action: String(args.action),
      scope: args.scope === 'universal' ? 'universal' : 'world',
      ...(typeof args.text === 'string' ? { text: args.text } : {}),
      ...(Array.isArray(args.tags) ? { tags: args.tags.filter((t): t is string => typeof t === 'string') } : {}),
      ...(typeof args.query === 'string' ? { query: args.query } : {}),
      ...(typeof args.id === 'string' ? { id: args.id } : {}),
    }) as Promise<Record<string, unknown>>,
  });
  add({
    name: 'memory_goals',
    title: 'Goal stack',
    description: 'Maintain the goal stack: action=list|push|update|pop. Update the top goal by default or by id; status=active|done|blocked.',
    schema: {
      action: z.enum(['list', 'push', 'update', 'pop']),
      text: z.string().optional(),
      note: z.string().optional(),
      id: z.string().optional(),
      status: z.enum(['active', 'done', 'blocked']).optional(),
    },
    handler: async (args) => runtime.memory.goalTool({
      action: String(args.action),
      ...(typeof args.text === 'string' ? { text: args.text } : {}),
      ...(typeof args.note === 'string' ? { note: args.note } : {}),
      ...(typeof args.id === 'string' ? { id: args.id } : {}),
      ...(args.status === 'active' || args.status === 'done' || args.status === 'blocked' ? { status: args.status } : {}),
    }) as Promise<Record<string, unknown>>,
  });

  // ---------- Traces / maintenance (curator) ----------

  add({
    name: 'traces_recent',
    title: 'Recent traces',
    description: 'Curator: recent tool calls and/or real skill runs with args, result summary, ok/duration, failure reasons, coverage. kind=tools|skill_runs|both (default both); optional tool, skill, ok filters.',
    schema: {
      limit: z.number().optional(),
      kind: z.enum(['tools', 'skill_runs', 'both']).optional(),
      tool: z.string().optional(),
      skill: z.string().optional(),
      ok: z.boolean().optional(),
    },
    handler: async (args) => {
      const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.max(1, Math.min(100, Math.floor(args.limit))) : 20;
      const kind = (args.kind ?? 'both') as 'tools' | 'skill_runs' | 'both';
      const out: Record<string, unknown> = { ok: true, kind, limit };
      if (kind === 'tools' || kind === 'both') {
        out.tool_calls = runtime.traces.recentToolCalls({
          limit,
          ...(typeof args.tool === 'string' ? { tool: args.tool } : {}),
          ...(typeof args.ok === 'boolean' ? { ok: args.ok } : {}),
        });
      }
      if (kind === 'skill_runs' || kind === 'both') {
        out.skill_runs = runtime.traces.recentSkillRuns({
          limit,
          ...(typeof args.skill === 'string' ? { skill: args.skill } : {}),
          ...(typeof args.ok === 'boolean' ? { ok: args.ok } : {}),
        });
      }
      return out;
    },
  });
  add({
    name: 'traces_stats',
    title: 'Trace statistics',
    description: 'Curator: per-skill stats (runs, success rate, duration, failure reasons), optional version stats, tool-call stats and totals.',
    schema: {
      skill: z.string().optional(),
      version: z.string().optional(),
      include_tools: z.boolean().optional(),
    },
    handler: async (args) => {
      const skill = typeof args.skill === 'string' && args.skill.trim() ? args.skill.trim().toLowerCase() : undefined;
      const out: Record<string, unknown> = {
        ok: true,
        total_skill_runs: runtime.traces.getTotalSkillRuns(),
        total_tool_calls: runtime.traces.getTotalToolCalls(),
        skills: runtime.traces.getSkillStats(skill),
      };
      if (args.include_tools !== false) out.tools = runtime.traces.getToolStats();
      if (skill && typeof args.version === 'string' && args.version.trim()) {
        out.version = args.version.trim();
        out.version_stats = runtime.traces.getVersionStats(skill, args.version.trim());
        out.version_recent_runs = runtime.traces.getVersionRuns(skill, args.version.trim(), 20);
      }
      return out;
    },
  });
  add({
    name: 'maintenance_report',
    title: 'Maintenance report',
    description: 'Curator: analyze real traces and the committed library and return concrete, actionable suggestions: repeated call sequences (n-gram mining), duplicated code, near-identical skills, zero-coverage functions, never-called skills (after enough real uses), flaky skills, expired aliases.',
    schema: {},
    handler: async () => buildMaintenanceReport({ store: runtime.store, traces: runtime.traces, config }) as unknown as Promise<Record<string, unknown>>,
  });

  // ---------- Registration with role filtering ----------

  for (const def of tools) {
    if (!(def.name in TOOL_ROLES)) {
      throw new Error(`Internal error: tool ${def.name} is missing from TOOL_ROLES`);
    }
    const toolRole = TOOL_ROLES[def.name];
    if (!roleAllows(role, toolRole)) continue;
    server.registerTool(
      def.name,
      { title: def.title, description: def.description, inputSchema: def.schema as never },
      (async (args: unknown) => {
        const typedArgs = asRecord(args);
        return runTool(def.name, typedArgs, () => def.handler(typedArgs));
      }) as never,
    );
  }

  // ---------- Prompts ----------

  const promptText = (name: 'player' | 'curator'): string => {
    const file = path.join(loaded.repoRoot, 'prompts', `${name}.md`);
    try {
      return fs.readFileSync(file, 'utf8');
    } catch (error) {
      logger.warn('Prompt file missing', { file, error: errorMessage(error) });
      return `Craftbot ${name} prompt file is missing at ${file}.`;
    }
  };
  server.registerPrompt('player', {
    title: 'Craftbot player agent prompt',
    description: 'System prompt for the player role: perception, Player API actions, skills, jobs, watchers, memory and library editing rules.',
  }, () => ({
    messages: [{ role: 'user', content: { type: 'text', text: promptText('player') } }],
  }));
  server.registerPrompt('curator', {
    title: 'Craftbot curator agent prompt',
    description: 'System prompt for the curator role: maintenance reports, trace analysis, library editing through the pipeline, budget and usage-data rules.',
  }, () => ({
    messages: [{ role: 'user', content: { type: 'text', text: promptText('curator') } }],
  }));

  // Expose a way for the entrypoint to mark transport readiness and fetch the tool count.
  (server as unknown as { __craftbotMarkConnected?: () => void }).__craftbotMarkConnected = () => {
    transportConnected = true;
  };
  (server as unknown as { __craftbotToolCount?: () => number }).__craftbotToolCount = () => tools.filter((d) => roleAllows(role, TOOL_ROLES[d.name] ?? 'curator')).length;
  return server;
}

export async function startStdioServer(loaded: LoadedConfig): Promise<{ runtime: CraftbotRuntime; close: () => Promise<void> }> {
  const runtime = await createRuntime(loaded);
  const server = createMcpServer(runtime);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  (server as unknown as { __craftbotMarkConnected?: () => void }).__craftbotMarkConnected?.();
  logger.info('Craftbot MCP server ready', {
    role: runtime.role,
    profile: loaded.config.perception.mode,
    version: loaded.config.server.version,
    tools: (server as unknown as { __craftbotToolCount?: () => number }).__craftbotToolCount?.() ?? 0,
    library: loaded.libraryDir,
  });
  if (loaded.config.server.auto_connect && (runtime.role === 'player' || runtime.role === 'all')) {
    void runtime.bot.connect().then((result) => {
      if (result.ok) logger.info('Auto-connected to Minecraft server', { server: `${loaded.config.server.host}:${loaded.config.server.port}` });
      else logger.warn('Auto-connect failed', result);
    }).catch((error) => logger.warn('Auto-connect threw', errorMessage(error)));
  }
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    try {
      await server.close();
    } catch (error) {
      logger.debug('MCP server close failed', errorMessage(error));
    }
    await runtime.close();
  };
  return { runtime, close };
}
