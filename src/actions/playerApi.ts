import { AsyncLocalStorage } from 'node:async_hooks';
import minecraftData from 'minecraft-data';
import type { IndexedData } from 'minecraft-data';
import type { Bot } from 'mineflayer';
import pathfinderPkg from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import type { AppConfig } from '../config.js';
import { logger } from '../logger.js';
import type { PerceptionService } from '../perception/service.js';
import { lookLabel, type RawStatus } from '../perception/profile.js';
import type { EventBus } from '../runtime/events.js';
import { delay, raceAbort, throwIfInterrupted, withTimeout, type JobContext } from '../runtime/context.js';
import { errorMessage, Interrupt } from '../util/errors.js';
import {
  compassFromYaw,
  directionFromYawPitch,
  distance,
  fromBotAngles,
  isFiniteVec,
  relativeTo,
  round1,
  roundVec,
  yawPitchTo,
  type Vec3Like,
} from '../util/geometry.js';
import type { ContainerItem, WorldMemory } from '../memory/worldMemory.js';
import { ACTION_API_METHODS, type ApiMethod } from '../runtime/apiSurface.js';
import { Humanizer } from './humanize.js';
import {
  clearCraftingGrid,
  closeBotWindow,
  craftOnceInWindow,
  openCraftingTable,
  recoverCraftingWindow,
  syncBotWindow,
  type CraftRecipe,
} from './crafting.js';

const { goals, Movements } = pathfinderPkg;
type MovementsInstance = InstanceType<typeof Movements>;

type BotBlock = NonNullable<ReturnType<Bot['blockAt']>>;
type BotItem = NonNullable<Bot['heldItem']>;
type BotWindow = NonNullable<Bot['currentWindow']>;
type BotEntity = Bot['entity'];

interface Snapshot {
  raw: RawStatus;
  inventory: Record<string, number>;
}

type Args = Record<string, unknown>;
type ActionResult = Record<string, unknown> & { ok: boolean; reason: string | null; state_delta: Record<string, unknown> };

type ResolvedBlock = { ok: true; pos: Vec3Like; handle: string | null } | { ok: false; reason: string };

const FACE_VECTORS: Record<string, Vec3Like> = {
  top: { x: 0, y: 1, z: 0 },
  bottom: { x: 0, y: -1, z: 0 },
  north: { x: 0, y: 0, z: -1 },
  south: { x: 0, y: 0, z: 1 },
  east: { x: 1, y: 0, z: 0 },
  west: { x: -1, y: 0, z: 0 },
};

const TOOL_MATERIALS: Array<[string, number]> = [
  ['netherite', 6],
  ['diamond', 5],
  ['iron', 4],
  ['stone', 3],
  ['golden', 2],
  ['wooden', 1],
];

const CONTAINER_BLOCKS = new Set([
  'chest', 'trapped_chest', 'ender_chest', 'barrel', 'hopper', 'dispenser', 'dropper',
]);

const INTERACTIVE_BLOCK_NAMES = new Set([
  'crafting_table', 'furnace', 'blast_furnace', 'smoker', 'anvil', 'chipped_anvil', 'damaged_anvil',
  'enchanting_table', 'brewing_stand', 'beacon', 'lectern', 'loom', 'cartography_table',
  'fletching_table', 'smithing_table', 'grindstone', 'stonecutter', 'composter', 'bell', 'respawn_anchor',
]);

interface PathfinderLike {
  setMovements(movements: MovementsInstance): void;
  goto(goal: unknown): Promise<void>;
  setGoal(goal: unknown): void;
  stop(): void;
  thinkTimeout: number;
  tickTimeout: number;
  searchRadius: number;
}

const SMELT_RECIPES: Record<string, string> = {
  raw_iron: 'iron_ingot',
  raw_gold: 'gold_ingot',
  raw_copper: 'copper_ingot',
  iron_ore: 'iron_ingot',
  deepslate_iron_ore: 'iron_ingot',
  gold_ore: 'gold_ingot',
  deepslate_gold_ore: 'gold_ingot',
  copper_ore: 'copper_ingot',
  deepslate_copper_ore: 'copper_ingot',
  sand: 'glass',
  red_sand: 'glass',
  cobblestone: 'stone',
  stone: 'smooth_stone',
  clay_ball: 'brick',
  clay: 'terracotta',
  netherrack: 'nether_brick',
  ancient_debris: 'netherite_scrap',
  beef: 'cooked_beef',
  porkchop: 'cooked_porkchop',
  chicken: 'cooked_chicken',
  mutton: 'cooked_mutton',
  rabbit: 'cooked_rabbit',
  cod: 'cooked_cod',
  salmon: 'cooked_salmon',
  potato: 'baked_potato',
  kelp: 'dried_kelp',
  oak_log: 'charcoal',
  spruce_log: 'charcoal',
  birch_log: 'charcoal',
  jungle_log: 'charcoal',
  acacia_log: 'charcoal',
  dark_oak_log: 'charcoal',
  cherry_log: 'charcoal',
  mangrove_log: 'charcoal',
  pale_oak_log: 'charcoal',
};

const FUEL_UNITS: Record<string, number> = {
  coal: 8,
  charcoal: 8,
  coal_block: 80,
  blaze_rod: 12,
  dried_kelp_block: 20,
  lava_bucket: 100,
  oak_planks: 1,
  spruce_planks: 1,
  birch_planks: 1,
  jungle_planks: 1,
  acacia_planks: 1,
  dark_oak_planks: 1,
  cherry_planks: 1,
  mangrove_planks: 1,
  pale_oak_planks: 1,
  oak_log: 1,
  spruce_log: 1,
  birch_log: 1,
  stick: 1,
  crafting_table: 1,
};

const FUEL_PRIORITY = ['coal', 'charcoal', 'coal_block', 'blaze_rod', 'dried_kelp_block', 'oak_planks', 'spruce_planks', 'birch_planks', 'stick', 'oak_log'];

/** Methods that touch the bot and therefore share the global action lock. */
const LOCKED_METHODS: ReadonlySet<string> = new Set<string>([
  ...ACTION_API_METHODS.filter((method) => method !== 'wait'),
  'lookAround',
  'inspect',
]);

/** Standard hint attached to failures so the model knows a useful next step. */
const FAILURE_SUGGESTIONS: Record<string, string> = {
  not_connected: 'Call bot_connect first, then retry.',
  missing_arguments: 'Check the tool schema and pass the required fields.',
  invalid_target: 'Pass an opaque handle (blk_* or mob_*) or a {x,y,z} position.',
  unknown_target: 'Use a handle from look_around, scan, or recall.',
  unknown_item: 'Check the item name with inventory().',
  out_of_reach: 'Walk closer with goto or move, then retry. For a block above you, get to a higher place beside it; jumping in place does not help.',
  not_visible: 'Get a clear line of sight to the target first.',
  target_not_visible: 'Look around or move closer to see the target again.',
  block_not_loaded: 'Look toward the area so the block loads, then retry.',
  cannot_dig: 'Pick a solid block that can be dug in survival.',
  not_diggable: 'Pick a block that can be dug in survival.',
  invalid_face: 'Use top, bottom, north, south, east, or west.',
  invalid_support: 'Place against a solid block, not air or liquid.',
  no_held_item: 'Equip an item or pass item to place/use.',
  held_item_not_placeable: 'Hold a placeable block, or pass item with a block name.',
  item_not_in_inventory: 'Check inventory() for items you really have.',
  item_not_in_container: 'Open the container and check its contents first.',
  place_occupied: 'Choose another face or clear the space first.',
  place_unconfirmed: 'Check whether the block appeared; try another face if the space is blocked.',
  place_timeout: 'Retry once; if it fails again, choose a different spot.',
  dig_timeout: 'Check the tool and try again; some blocks need the right tool.',
  goal_not_observed: 'Look toward the place first, or use an observed handle or saved waypoint.',
  no_path: 'Try a closer visible spot or waypoint. For a block above you, move to higher ground or use pillar_up. For a one-block step, use move with jump=true.',
  waypoint_not_found: 'List saved waypoints with memory_waypoints.',
  inventory_full: 'Store or drop items to free inventory slots.',
  container_empty: 'Pick a container that has items.',
  container_full: 'Free space in the container or take something out first.',
  no_open_window: 'Use open_container first, or pass target to this tool.',
  window_already_open: 'Close the open window with close_container first.',
  window_closed: 'Open the container again and retry.',
  click_timeout: 'Check the window state and retry.',
  not_a_container: 'Choose a chest, barrel, furnace, shulker box, or other container block.',
  not_a_bed: 'Target a bed block.',
  bed_not_found: 'Look around for a bed within reach.',
  bed_unsafe: 'Fight nearby monsters or move to a safer bed.',
  bed_obstructed: 'Clear the space around the bed.',
  not_night: 'Wait for night or a thunderstorm.',
  already_sleeping: 'Wait until you wake up.',
  no_food: 'Get food first.',
  not_food: 'Choose a food item.',
  not_hungry: 'No need to eat right now.',
  eat_failed: 'Retry with a different food item.',
  missing_ingredients: 'Gather the missing materials first; check inventory().',
  no_recipe: 'Check the item name; this item has no crafting recipe.',
  crafting_table_not_found: 'Look around for a crafting table or place one nearby.',
  craft_timeout: 'Check inventory() and the crafting grid; the craft may have finished on the server.',
  craft_incomplete: 'Check inventory() and the crafting grid, then craft the remaining amount if needed.',
  craft_failed: 'Check inventory() and the recipe, then retry.',
  crafting_grid_blocked: 'Move leftover items out of the crafting grid, then retry.',
  craft_table_open_failed: 'Move closer to the crafting table, check line of sight, then retry.',
  ingredient_placement_failed: 'Check the crafting grid and inventory, then retry.',
  ingredient_placement_failed_note: 'Check the crafting grid and inventory, then retry.',
  craft_not_consumed: 'The result slot did not clear. Check inventory() and the crafting grid before retrying.',
  craft_click_failed: 'Check the window state and retry.',
  pillar_blocked: 'You need free space above your head to build up.',
  pillar_place_failed: 'Check that a solid block is under you and a full block item is in the inventory.',
  pillar_jump_failed: 'Move to open ground and retry pillar_up.',
  pillar_failed: 'Check your footing and the block item, then retry.',
  no_pillar_block: 'Carry a full block such as dirt, cobblestone, or planks to build up.',
  no_smelt_recipe: 'Check the item name; it cannot be smelted or cooked.',
  missing_fuel: 'Get fuel such as coal, charcoal, or planks.',
  not_a_fuel: 'Use coal, charcoal, planks, wood, or another known fuel.',
  furnace_not_found: 'Look around for a furnace or place one nearby.',
  furnace_not_empty: 'Open the furnace and take out its items first.',
  furnace_closed: 'Open the furnace again and retry.',
  furnace_timeout: 'Check the furnace and retry.',
  smelt_timeout: 'Check the furnace; some items may have finished.',
  smelt_incomplete: 'Check the furnace and inventory; retry the remaining amount.',
  smelt_failed: 'Check the furnace and inventory, then retry.',
  no_suitable_tool: 'Craft or find a suitable tool first.',
  equip_failed: 'Move the item into the hotbar and retry select_hotbar.',
  invalid_purpose: 'Use purpose=dig or purpose=weapon.',
  invalid_direction: 'Use forward/strafe values from -1 to 1.',
  invalid_duration: 'Check the allowed duration range.',
  empty_move: 'Set at least one movement control.',
  invalid_slot: 'Check the slot number in the tool description.',
  invalid_button: 'Use button 0 or 1.',
  invalid_click_mode: 'Use mode 0 (normal) or 1 (shift-click).',
  invalid_count: 'Use a positive whole number within the allowed range.',
  invalid_radius: 'Use a small positive radius.',
  commands_forbidden: 'This bot cannot run server commands. Use normal chat or actions.',
  attack_failed: 'Try again while the target is still in reach.',
  look_failed: 'Try looking again with a valid target or angles.',
  move_failed: 'Try a shorter move.',
  equip_failed_note: 'Check the inventory and retry.',
  sleep_failed: 'Check that the bed is safe and unobstructed.',
  use_failed: 'Hold the right item and retry.',
  no_offhand_item: 'Put an item in the off-hand slot first.',
};

function asRecord(value: unknown): Args {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Args) : {};
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function toolKind(name: string): string | null {
  if (name === 'shears') return 'shears';
  for (const kind of ['pickaxe', 'axe', 'shovel', 'hoe', 'sword']) {
    if (name.endsWith(`_${kind}`)) return kind;
  }
  return null;
}

function materialRank(name: string): number {
  for (const [material, rank] of TOOL_MATERIALS) {
    if (name.startsWith(`${material}_`)) return rank;
  }
  return 0;
}

function preferredToolKind(blockName: string): string | null {
  if (/(_log|_wood|_stem|_hyphae|_planks|chest|crafting_table|bookshelf|barrel|fletching_table|cartography_table|loom|composter|beehive|note_block|jukebox)/.test(blockName)) return 'axe';
  if (/(dirt|grass_block|sand|gravel|clay|soul_soil|soul_sand|snow|farmland|mud|podzol|mycelium)/.test(blockName)) return 'shovel';
  if (/(leaves|wool|vine|cobweb)/.test(blockName)) return 'shears';
  if (/(stone|cobble|ore|deepslate|obsidian|netherrack|brick|basalt|blackstone|granite|diorite|andesite|tuff|terracotta|amethyst|furnace|anvil|concrete|sandstone|prismarine|quartz)/.test(blockName)) return 'pickaxe';
  return null;
}

/**
 * The single Player API door. MCP tools and sandboxed skills call this class;
 * neither ever receives the Mineflayer bot or any raw game object.
 */
export class PlayerApi {
  private readonly mcData: IndexedData;
  private readonly humanizer: Humanizer;
  private lastAttackAt = 0;
  private openContainerPos: Vec3Like | null = null;
  private readonly actionLockStore = new AsyncLocalStorage<boolean>();
  private actionLockTail: Promise<void> = Promise.resolve();

  constructor(
    private readonly config: AppConfig,
    private readonly getBot: () => Bot | null,
    private readonly isConnected: () => boolean,
    private readonly perception: PerceptionService,
    private readonly memory: WorldMemory,
    private readonly events: EventBus,
  ) {
    this.mcData = minecraftData(config.server.version);
    this.humanizer = new Humanizer(config.humanize);
  }

  // ---------- Snapshot / result plumbing ----------

  private bot(): Bot | null {
    const bot = this.getBot();
    return bot && this.isConnected() ? bot : null;
  }

  private inventoryCounts(bot: Bot): Record<string, number> {
    const slots = bot.inventory?.slots ?? [];
    const counts: Record<string, number> = {};
    for (let slot = 9; slot <= 44; slot += 1) {
      const item = slots[slot] as { name?: string; count?: number } | null | undefined;
      if (item?.name && item.count) counts[item.name] = (counts[item.name] ?? 0) + item.count;
    }
    return counts;
  }

  private snapshot(): Snapshot | null {
    const bot = this.bot();
    const raw = this.perception.rawStatus();
    if (!bot || !raw) return null;
    return { raw, inventory: this.inventoryCounts(bot) };
  }

  private computeDelta(before: Snapshot | null, after: Snapshot | null, mode: AppConfig['perception']['mode']): Record<string, unknown> {
    if (!before || !after) return {};
    const a = before.raw;
    const b = after.raw;
    const delta: Record<string, unknown> = {};
    if (round1(a.health) !== round1(b.health)) delta.health = { from: round1(a.health), to: round1(b.health) };
    if (a.food !== b.food) delta.food = { from: a.food, to: b.food };
    if (a.oxygen !== b.oxygen) delta.oxygen = { from: a.oxygen, to: b.oxygen };
    const moved = distance(a.position, b.position);
    if (moved > 0.05) {
      if (mode === 'strict') {
        delta.position = { moved_blocks: round1(moved), coordinates: 'hidden' };
      } else {
        delta.position = { moved_blocks: round1(moved), to: roundVec(b.position, 2) };
      }
    }
    const yawDegA = (a.yaw * 180) / Math.PI;
    const yawDegB = (b.yaw * 180) / Math.PI;
    const pitchDegA = (a.pitch * 180) / Math.PI;
    const pitchDegB = (b.pitch * 180) / Math.PI;
    if (Math.abs(yawDegA - yawDegB) > 0.5 || Math.abs(pitchDegA - pitchDegB) > 0.5) {
      delta.facing = this.perception.status().facing ?? null;
    }
    if (JSON.stringify(a.heldItem) !== JSON.stringify(b.heldItem)) delta.held_item = b.heldItem;
    if (a.selectedSlot !== b.selectedSlot) delta.selected_slot = b.selectedSlot;
    const invDelta: Record<string, number> = {};
    const names = new Set([...Object.keys(before.inventory), ...Object.keys(after.inventory)]);
    for (const name of [...names].sort()) {
      const diff = (after.inventory[name] ?? 0) - (before.inventory[name] ?? 0);
      if (diff !== 0) invDelta[name] = diff;
    }
    if (Object.keys(invDelta).length > 0) delta.inventory_delta = invDelta;
    return delta;
  }

  private finish(before: Snapshot | null, ok: boolean, reason: string | null, extra: Record<string, unknown> = {}): ActionResult {
    const after = this.snapshot();
    const here = after
      ? {
          facing: { compass: compassFromYaw(after.raw.yaw), look: lookLabel(after.raw.pitch) },
          on_ground: after.raw.onGround,
          ...(this.config.perception.mode !== 'strict' ? { position: roundVec(after.raw.position, 2) } : {}),
        }
      : null;
    return {
      ok,
      reason: ok ? null : (reason ?? 'action_failed'),
      ...extra,
      ...(here ? { here } : {}),
      state_delta: this.computeDelta(before, after, this.config.perception.mode),
    };
  }

  private notConnected(): ActionResult {
    return { ok: false, reason: 'not_connected', state_delta: {}, suggest: 'Call bot_connect first, then retry.' };
  }

  /** Serialize game actions across direct tool calls, jobs, and watcher built-ins. */
  private async withActionLock<T>(work: () => Promise<T>, ctx?: JobContext | null): Promise<T> {
    if (this.actionLockStore.getStore()) return work();
    const previous = this.actionLockTail;
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    this.actionLockTail = previous.then(() => current);
    try {
      await raceAbort(previous, ctx);
      return await this.actionLockStore.run(true, work);
    } finally {
      release();
    }
  }

  private failure(before: Snapshot | null, reason: string, extra: Record<string, unknown> = {}): ActionResult {
    const suggest = typeof extra.suggest === 'string'
      ? extra.suggest
      : (FAILURE_SUGGESTIONS[reason] ?? 'Read the reason and change the approach before retrying.');
    return this.finish(before, false, reason, { ...extra, suggest });
  }

  private withPosition(extra: Record<string, unknown>, position: Vec3Like): Record<string, unknown> {
    if (this.config.perception.mode === 'strict') return extra;
    return { ...extra, position: roundVec(position, 1) };
  }

  private eyePosition(bot: Bot): Vec3Like {
    const p = bot.entity.position;
    return { x: p.x, y: p.y + 1.62, z: p.z };
  }

  private blockCenter(pos: Vec3Like): Vec3Like {
    return { x: Math.floor(pos.x) + 0.5, y: Math.floor(pos.y) + 0.5, z: Math.floor(pos.z) + 0.5 };
  }

  private async lookAtPoint(bot: Bot, point: Vec3Like, ctx?: JobContext | null): Promise<void> {
    const { yaw, pitch } = yawPitchTo(this.eyePosition(bot), point);
    await this.humanizer.smoothLook(bot, yaw, pitch, ctx);
  }

  /** Unit look vector in the same convention as yawPitchTo / visibility. */
  private lookDirection(bot: Bot): Vec3Like {
    const angles = fromBotAngles(bot.entity.yaw ?? 0, bot.entity.pitch ?? 0);
    return directionFromYawPitch(angles.yaw, angles.pitch);
  }

  /** Pick the block face the eye can see, plus the center point of that face. */
  private blockFaceToward(bot: Bot, pos: Vec3Like): { name: keyof typeof FACE_VECTORS; vector: Vec3Like; point: Vec3Like } {
    const eye = this.eyePosition(bot);
    const base = { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) };
    const center = this.blockCenter(base);
    const candidates: Array<{ name: keyof typeof FACE_VECTORS; overhang: number }> = [
      { name: 'west', overhang: base.x - eye.x },
      { name: 'east', overhang: eye.x - (base.x + 1) },
      { name: 'bottom', overhang: base.y - eye.y },
      { name: 'top', overhang: eye.y - (base.y + 1) },
      { name: 'north', overhang: base.z - eye.z },
      { name: 'south', overhang: eye.z - (base.z + 1) },
    ];
    let chosen = candidates[0];
    for (const candidate of candidates) {
      if (candidate.overhang > chosen.overhang) chosen = candidate;
    }
    const face = chosen.overhang > 0 ? chosen.name : 'top';
    const vector = FACE_VECTORS[face];
    return {
      name: face,
      vector,
      point: {
        x: center.x + vector.x * 0.5,
        y: center.y + vector.y * 0.5,
        z: center.z + vector.z * 0.5,
      },
    };
  }

  private resolveBlockTarget(target: unknown): ResolvedBlock {
    if (typeof target === 'string') {
      if (!target.startsWith('blk_')) return { ok: false, reason: 'unknown_target' };
      const resolved = this.perception.resolveBlockHandle(target);
      if (!resolved) return { ok: false, reason: 'unknown_target' };
      const p = resolved.position;
      return { ok: true, pos: { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) }, handle: target };
    }
    if (!isFiniteVec(target)) return { ok: false, reason: 'invalid_target' };
    return { ok: true, pos: { x: Math.floor(target.x), y: Math.floor(target.y), z: Math.floor(target.z) }, handle: null };
  }

  private findReachableBlock(bot: Bot, predicate: (name: string) => boolean): BotBlock | null {
    const eye = this.eyePosition(bot);
    const radius = Math.max(24, Math.ceil(this.config.limits.max_reach) + 1);
    const blocks = this.perception.observed.findBlocks(this.perception.dimension(), bot.entity.position, radius, predicate, 24);
    let best: { block: BotBlock; dist: number } | null = null;
    for (const entry of blocks) {
      const center = this.blockCenter(entry);
      const dist = distance(eye, center);
      if (dist > this.config.limits.max_reach + 0.01) continue;
      if (!this.perception.hasLineOfSightToBlock(entry)) continue;
      const block = bot.blockAt(new Vec3(entry.x, entry.y, entry.z));
      if (block && (best === null || dist < best.dist)) {
        best = { block, dist };
      }
    }
    return best?.block ?? null;
  }

  private nearestObservedBlock(bot: Bot, predicate: (name: string) => boolean): { handle: string; pos: Vec3Like } | null {
    const dimension = this.perception.dimension();
    const blocks = this.perception.observed.findBlocks(dimension, bot.entity.position, 24, predicate, 16);
    const nearest = blocks[0];
    if (!nearest) return null;
    return {
      pos: { x: nearest.x, y: nearest.y, z: nearest.z },
      handle: this.perception.issueBlockHandle(dimension, nearest),
    };
  }

  private freeInventorySlots(bot: Bot): number {
    const slots = bot.inventory?.slots ?? [];
    let free = 0;
    for (let slot = 9; slot <= 44; slot += 1) {
      const item = slots[slot] as { name?: string } | null | undefined;
      if (!item?.name) free += 1;
    }
    return free;
  }

  private inventoryGained(before: Record<string, number>, after: Record<string, number>): number {
    let total = 0;
    for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const diff = (after[name] ?? 0) - (before[name] ?? 0);
      if (diff > 0) total += diff;
    }
    return total;
  }

  private inventoryLost(before: Record<string, number>, after: Record<string, number>): number {
    let total = 0;
    for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const diff = (before[name] ?? 0) - (after[name] ?? 0);
      if (diff > 0) total += diff;
    }
    return total;
  }

  private inventoryPositiveDelta(before: Record<string, number>, after: Record<string, number>): Record<string, number> {
    const delta: Record<string, number> = {};
    for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const diff = (after[name] ?? 0) - (before[name] ?? 0);
      if (diff > 0) delta[name] = diff;
    }
    return delta;
  }

  private inventoryNegativeDelta(before: Record<string, number>, after: Record<string, number>): Record<string, number> {
    const delta: Record<string, number> = {};
    for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const diff = (before[name] ?? 0) - (after[name] ?? 0);
      if (diff > 0) delta[name] = diff;
    }
    return delta;
  }

  private windowInventoryStart(window: BotWindow): number {
    const value = (window as unknown as { inventoryStart?: number }).inventoryStart;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    return Math.max(0, (window.slots ?? []).length - 36);
  }

  // ---------- Perception-facing methods ----------

  status(): Record<string, unknown> {
    return this.perception.status();
  }

  lookAround(args: Args = {}, ctx?: JobContext | null): Promise<Record<string, unknown>> {
    return this.perception.lookAround({ restore_view: args.restore_view === true, refresh: args.refresh === true }, ctx);
  }

  scan(name: string, radius?: number, limit?: number): Record<string, unknown> {
    return this.perception.scan(name, radius, limit);
  }

  inspect(target: string | Vec3Like, ctx?: JobContext | null): Promise<Record<string, unknown>> {
    return this.perception.inspect(target, ctx);
  }

  recall(query: string, limit?: number): Promise<Record<string, unknown>> {
    return this.perception.recall(query, limit);
  }

  inventory(): Record<string, unknown> {
    return this.perception.inventory();
  }

  // ---------- Primitives ----------

  async move(args: Args, ctx?: JobContext | null): Promise<ActionResult> {
    throwIfInterrupted(ctx);
    const bot = this.bot();
    if (!bot) return this.notConnected();
    const before = this.snapshot();
    const forward = asNumber(args.forward) ?? 0;
    const strafe = asNumber(args.strafe) ?? 0;
    const jump = args.jump === true;
    const sprint = args.sprint === true;
    const sneak = args.sneak === true;
    const durationMs = asNumber(args.duration_ms) ?? 500;
    if (forward < -1 || forward > 1 || strafe < -1 || strafe > 1) {
      return this.failure(before, 'invalid_direction', { max: 1, min: -1 });
    }
    if (durationMs < 50 || durationMs > 10000) return this.failure(before, 'invalid_duration', { min: 50, max: 10000 });
    const active: Array<'forward' | 'back' | 'left' | 'right' | 'jump' | 'sprint' | 'sneak'> = [];
    if (forward > 0.1) active.push('forward');
    else if (forward < -0.1) active.push('back');
    if (strafe > 0.1) active.push('right');
    else if (strafe < -0.1) active.push('left');
    if (jump) active.push('jump');
    if (sprint) active.push('sprint');
    if (sneak) active.push('sneak');
    if (active.length === 0) return this.failure(before, 'empty_move');
    try {
      if (bot.isSleeping) await bot.wake();
      await this.humanizer.pause('reaction', ctx);
      for (const control of active) bot.setControlState(control, true);
      const startPos = bot.entity.position.clone();
      const startAt = Date.now();
      let autoJumped = false;
      let jumpUntil = 0;
      let lastProgressAt = startAt;
      let lastPos = startPos.clone();
      let observedStepUp = false;
      let stepBlock: string | null = null;
      const moving = forward > 0.1 || forward < -0.1 || strafe > 0.1 || strafe < -0.1;
      try {
        if (!jump && moving) {
          // Walk in short slices while the controls are held. If the bot stops
          // moving at a one-block step, press jump like a player holding space.
          while (Date.now() - startAt < durationMs) {
            throwIfInterrupted(ctx);
            const remaining = durationMs - (Date.now() - startAt);
            await delay(Math.min(100, Math.max(1, remaining)), ctx);
            const now = Date.now();
            if (jumpUntil > 0 && now >= jumpUntil) {
              bot.setControlState('jump', false);
              jumpUntil = 0;
            }
            const p = bot.entity.position;
            const movedSince = Math.hypot(p.x - lastPos.x, p.y - lastPos.y, p.z - lastPos.z);
            if (movedSince >= 0.1) {
              lastPos = p.clone();
              lastProgressAt = now;
              continue;
            }
            if (jumpUntil === 0 && now - lastProgressAt >= 200) {
              const step = this.perception.stepAhead(forward, strafe);
              if (step.step_up) {
                observedStepUp = true;
                stepBlock = stepBlock ?? step.block;
                bot.setControlState('jump', true);
                jumpUntil = now + 350;
                autoJumped = true;
                lastProgressAt = now;
                lastPos = p.clone();
              } else if (step.block) {
                stepBlock = stepBlock ?? step.block;
              }
            }
          }
        } else {
          await delay(durationMs, ctx);
        }
      } finally {
        for (const control of active) bot.setControlState(control, false);
        if (autoJumped) bot.setControlState('jump', false);
      }
      await this.humanizer.pause('action', ctx);
      const endPos = bot.entity.position;
      const moved = distance(startPos, endPos);
      const speed = sneak ? 1.3 : sprint ? 5.6 : 4.3;
      const expected = (durationMs / 1000) * speed;
      const inWater = Boolean((bot.entity as BotEntity & { isInWater?: boolean }).isInWater);
      const blocked = !inWater && durationMs >= 250 && moved < Math.max(0.25, expected * 0.35);
      const extra: Record<string, unknown> = {};
      if (autoJumped) {
        extra.auto_jumped = true;
        extra.note = 'Auto-jumped a one-block step while moving.';
      }
      if (blocked) {
        extra.blocked = true;
        if (observedStepUp) extra.step_up = true;
        if (stepBlock) extra.blocked_by = stepBlock;
        extra.suggest = observedStepUp
          ? 'You hit a one-block step. Retry with jump=true (move forward with jump) or use goto.'
          : 'You are blocked. Try a different direction or use goto.';
      }
      return this.finish(before, true, null, extra);
    } catch (error) {
      if (error instanceof Interrupt) throw error;
      return this.failure(before, 'move_failed', { detail: errorMessage(error) });
    }
  }

  async look(args: Args, ctx?: JobContext | null): Promise<ActionResult> {
    throwIfInterrupted(ctx);
    const bot = this.bot();
    if (!bot) return this.notConnected();
    const before = this.snapshot();
    const pose = this.perception.pose();
    let yaw = pose?.yaw ?? 0;
    let pitch = pose?.pitch ?? 0;
    const target = args.target;
    if (target !== undefined && target !== null) {
      let point: Vec3Like | null = null;
      if (typeof target === 'string') {
        if (target.startsWith('mob_')) {
          const snap = this.perception.resolveEntitySnapshot(target, false);
          const record = snap ? snap.record : this.perception.observed.getEntity(target);
          if (!record) return this.failure(before, 'unknown_target');
          const height = snap ? Number((snap.entity as BotEntity & { height?: number }).height ?? 1.8) : 1.8;
          point = { x: record.x, y: record.y + Math.max(0.3, height * 0.6), z: record.z };
        } else if (target.startsWith('blk_')) {
          const resolved = this.resolveBlockTarget(target);
          if (!resolved.ok) return this.failure(before, resolved.reason);
          point = this.blockCenter(resolved.pos);
        } else {
          return this.failure(before, 'unknown_target');
        }
      } else if (isFiniteVec(target)) {
        point = { x: target.x, y: target.y, z: target.z };
      } else {
        return this.failure(before, 'invalid_target');
      }
      const angles = yawPitchTo(this.eyePosition(bot), point);
      yaw = angles.yaw;
      pitch = angles.pitch;
    } else {
      const yawDeg = asNumber(args.yaw_deg);
      const pitchDeg = asNumber(args.pitch_deg);
      if (yawDeg !== null) yaw = (yawDeg * Math.PI) / 180;
      if (pitchDeg !== null) pitch = (pitchDeg * Math.PI) / 180;
      if (yawDeg === null && pitchDeg === null) return this.failure(before, 'missing_arguments', { needed: ['yaw_deg', 'pitch_deg', 'target'] });
    }
    try {
      await this.humanizer.smoothLook(bot, yaw, pitch, ctx);
      const raw = this.perception.rawStatus();
      const facing = raw ? this.perception.status().facing : null;
      return this.finish(before, true, null, { facing });
    } catch (error) {
      if (error instanceof Interrupt) throw error;
      return this.failure(before, 'look_failed', { detail: errorMessage(error) });
    }
  }

  async dig(args: Args, ctx?: JobContext | null): Promise<ActionResult> {
    throwIfInterrupted(ctx);
    const bot = this.bot();
    if (!bot) return this.notConnected();
    const before = this.snapshot();
    const resolved = this.resolveBlockTarget(args.target);
    if (!resolved.ok) return this.failure(before, resolved.reason);
    const pos = resolved.pos;
    const maxReach = this.config.limits.max_reach;
    const center = this.blockCenter(pos);
    let eye = this.eyePosition(bot);
    let dist = distance(eye, center);
    let approach: Record<string, unknown> | null = null;
    const inReachNow = dist <= maxReach + 0.01;
    const visibleNow = this.perception.hasLineOfSightToBlock(pos);
    if (!inReachNow || !visibleNow) {
      // Dig is a trusted built-in: walk to a position with reach and line of
      // sight first, then apply the normal checks from the new position.
      const above = center.y > eye.y;
      const walk = await this.goto({ target: args.target, range: 1 }, ctx);
      approach = {
        attempted: true,
        ok: walk.ok === true,
        reason: walk.reason ?? null,
        ...(typeof walk.detail === 'string' ? { detail: walk.detail } : {}),
        ...(inReachNow ? {} : { walked_closer: walk.ok === true }),
      };
      if (!walk.ok) {
        const stillOut = dist > maxReach + 0.01;
        return this.failure(before, stillOut ? 'out_of_reach' : 'not_visible', {
          distance: round1(dist),
          max: maxReach,
          approach,
          ...(stillOut && above ? { above: true } : {}),
          ...this.withPosition({}, pos),
          ...(stillOut
            ? {
                suggest: above
                  ? 'Could not walk into reach. Move to a higher place beside the block, or use pillar_up to build up to it, then dig again. If the gap is one block, walk into the step with jump=true.'
                  : 'Could not walk into reach. Try goto with a closer spot, then dig again.',
              }
            : {
                note: 'Line of sight to the block is still blocked by another block.',
                suggest: 'Move to a side where the block is visible, then dig again.',
              }),
        });
      }
      eye = this.eyePosition(bot);
      dist = distance(eye, center);
      if (dist > maxReach + 0.01) {
        const aboveNow = center.y > eye.y;
        return this.failure(before, 'out_of_reach', {
          distance: round1(dist),
          max: maxReach,
          approach,
          ...(aboveNow ? { above: true } : {}),
          suggest: aboveNow
            ? 'Walked closer, but the block is still above you and out of reach. Move to a higher place beside it, or use pillar_up to build up to it. Jumping in place will not help.'
            : 'Walked closer, but the block is still out of reach. Use goto with a smaller range or move to a better spot.',
        });
      }
    }
    const block = bot.blockAt(new Vec3(pos.x, pos.y, pos.z));
    if (!block) return this.failure(before, 'block_not_loaded');
    const data = this.mcData.blocksByName[block.name];
    if (block.name === 'air' || block.name === 'cave_air' || block.name === 'void_air' || block.name === 'water' || block.name === 'lava') {
      return this.failure(before, 'cannot_dig', { block: block.name });
    }
    if (!(data?.diggable ?? block.diggable)) {
      return this.failure(before, 'not_diggable', { block: block.name });
    }
    // Line of sight does not depend on facing. Check it before turning so an
    // occluded block still fails fast instead of spinning toward a wall.
    if (!this.perception.hasLineOfSightToBlock(pos)) {
      return this.failure(before, 'not_visible', {
        ...this.withPosition({}, pos),
        ...(approach ? { approach } : {}),
        note: 'Line of sight to the block is blocked by another block.',
        suggest: 'Move to a side where the block is visible, then dig again.',
      });
    }
    const face = this.blockFaceToward(bot, pos);
    const tool = this.chooseBestTool(bot, block.name, 'dig');
    const handle = this.perception.markBlockObserved(pos, block.name);
    let keepLooking: (() => void) | null = null;
    try {
      // Turn smoothly toward the face first, then dig that face. Mineflayer is
      // told to use the real face (not forceLook 'ignore') so the bot cannot
      // break a block while actually looking elsewhere.
      await this.lookAtPoint(bot, face.point, ctx);
      if (tool.item && bot.heldItem?.name !== tool.item.name) {
        try {
          await raceAbort(bot.equip(tool.item, 'hand'), ctx);
        } catch (error) {
          if (error instanceof Interrupt) throw error;
          // Keep digging with the current item if equipping fails.
        }
      }
      await this.humanizer.pause('action', ctx);
      const aimPoint = new Vec3(face.point.x, face.point.y, face.point.z);
      const maxCos = Math.cos((10 * Math.PI) / 180);
      keepLooking = () => {
        if (!bot.entity?.position) return;
        const eye = this.eyePosition(bot);
        const dx = face.point.x - eye.x;
        const dy = face.point.y - eye.y;
        const dz = face.point.z - eye.z;
        const length = Math.hypot(dx, dy, dz) || 1;
        const look = this.lookDirection(bot);
        if ((look.x * dx + look.y * dy + look.z * dz) / length < maxCos) {
          void bot.lookAt(aimPoint, true).catch(() => {});
        }
      };
      bot.on('physicsTick' as never, keepLooking as never);
      const digging = bot.dig(block, true, new Vec3(face.vector.x, face.vector.y, face.vector.z));
      let abortListener: (() => void) | null = null;
      if (ctx) {
        abortListener = () => {
          try {
            bot.stopDigging();
            bot.clearControlStates();
          } catch {
            // no-op
          }
        };
        ctx.signal.addEventListener('abort', abortListener, { once: true });
      }
      try {
        await raceAbort(withTimeout(digging, 45000, 'dig_timeout'), ctx);
      } finally {
        if (ctx && abortListener) ctx.signal.removeEventListener('abort', abortListener);
      }
      await this.humanizer.pause('action', ctx);
      const afterBlock = bot.blockAt(new Vec3(pos.x, pos.y, pos.z));
      let removed = false;
      if (!afterBlock || afterBlock.name === 'air' || afterBlock.name === 'cave_air' || afterBlock.name === 'void_air') {
        this.perception.noteBlockRemoved(pos);
        removed = true;
      } else {
        this.perception.markBlockObserved(pos, afterBlock.name);
      }
      // Pick up the drop that landed near the broken block (best effort).
      // Look down at the block's base first so a drop on the ground enters
      // the field of view instead of staying unseen behind the old dig face.
      let collected = 0;
      let collectReason: string | null = null;
      let dropsSeen = 0;
      if (removed && args.collect !== false) {
        try {
          try {
            await this.lookAtPoint(bot, { x: center.x, y: pos.y - 0.5, z: center.z }, ctx);
          } catch (error) {
            if (error instanceof Interrupt) throw error;
          }
          await delay(220, ctx);
          this.perception.refresh(true);
          const nearDrops = this.perception.observed
            .listEntities(this.perception.dimension(), { limit: 60 })
            .filter((record) => record.kind === 'item'
              && distance(pos, record) <= 4.5
              && (record.in_view || record.last_seen_ago_s <= 10));
          dropsSeen = nearDrops.length;
          if (nearDrops.length > 0) {
            const pick = await this.collectDrops({ radius: 4.5 }, ctx);
            collected = Number(pick.collected ?? 0);
            if (!pick.ok) collectReason = String(pick.reason ?? 'collect_failed');
            else if (collected < nearDrops.length) {
              collectReason = typeof pick.note === 'string' ? pick.note : 'Some drops were not collected.';
            }
          }
        } catch (error) {
          if (error instanceof Interrupt) throw error;
          collectReason = errorMessage(error);
        }
      }
      return this.finish(before, true, null, {
        block: block.name,
        target: handle,
        face: face.name,
        collected,
        ...(dropsSeen > 0 ? { drops_nearby: dropsSeen } : {}),
        ...(approach ? { approach, walked_closer: approach.ok === true } : {}),
        ...(collectReason ? { collect_note: `Could not collect every drop (${collectReason}).` } : {}),
        ...this.withPosition({}, pos),
      });
    } catch (error) {
      try {
        bot.stopDigging();
      } catch {
        // no-op
      }
      if (error instanceof Interrupt) throw error;
      const msg = errorMessage(error);
      return this.failure(before, /timeout|timed out/i.test(msg) ? 'dig_timeout' : 'dig_failed', { detail: msg });
    } finally {
      if (keepLooking) bot.removeListener('physicsTick' as never, keepLooking as never);
    }
  }

  async place(args: Args, ctx?: JobContext | null): Promise<ActionResult> {
    throwIfInterrupted(ctx);
    const bot = this.bot();
    if (!bot) return this.notConnected();
    const before = this.snapshot();
    const explicitFace = asString(args.face)?.toLowerCase() ?? null;
    if (explicitFace && !FACE_VECTORS[explicitFace]) return this.failure(before, 'invalid_face', { allowed: Object.keys(FACE_VECTORS) });
    const resolved = this.resolveBlockTarget(args.target);
    if (!resolved.ok) return this.failure(before, resolved.reason);
    const refPos = resolved.pos;
    const eye = this.eyePosition(bot);
    const refCenter = this.blockCenter(refPos);
    const dist = distance(eye, refCenter);
    if (dist > this.config.limits.max_reach + 0.01) return this.failure(before, 'out_of_reach', { distance: round1(dist), max: this.config.limits.max_reach });
    const refBlock = bot.blockAt(new Vec3(refPos.x, refPos.y, refPos.z));
    if (!refBlock || refBlock.name === 'air' || refBlock.name === 'water' || refBlock.name === 'lava') {
      return this.failure(before, 'invalid_support', { block: refBlock?.name ?? null });
    }
    // Equip the requested item by name so the model does not have to select it first.
    const requestedItem = asString(args.item);
    if (requestedItem) {
      const found = (bot.inventory.items() as BotItem[]).find((item) => item.name === requestedItem) ?? null;
      if (!found) return this.failure(before, 'item_not_in_inventory', { item: requestedItem });
      if (bot.heldItem?.name !== requestedItem) {
        try {
          await this.humanizer.pause('action', ctx);
          await raceAbort(bot.equip(found, 'hand'), ctx);
          await this.humanizer.pause('action', ctx);
        } catch (error) {
          if (error instanceof Interrupt) throw error;
          return this.failure(before, 'equip_failed', { detail: errorMessage(error), item: requestedItem });
        }
      }
    }
    const held = bot.heldItem as BotItem | null;
    if (!held) return this.failure(before, 'no_held_item');
    if (!this.mcData.blocksByName[held.name]) return this.failure(before, 'held_item_not_placeable', { held_item: held.name });

    const toward = this.blockFaceToward(bot, refPos);
    const faceOrder: Array<keyof typeof FACE_VECTORS> = [];
    const pushFace = (name: keyof typeof FACE_VECTORS): void => {
      if (!faceOrder.includes(name)) faceOrder.push(name);
    };
    if (explicitFace) pushFace(explicitFace as keyof typeof FACE_VECTORS);
    pushFace(toward.name);
    const facePoint = (name: keyof typeof FACE_VECTORS): Vec3Like => {
      const vector = FACE_VECTORS[name];
      return {
        x: refCenter.x + vector.x * 0.5,
        y: refCenter.y + vector.y * 0.5,
        z: refCenter.z + vector.z * 0.5,
      };
    };
    for (const name of (Object.keys(FACE_VECTORS) as Array<keyof typeof FACE_VECTORS>).sort((a, b) => distance(eye, facePoint(a)) - distance(eye, facePoint(b)))) {
      pushFace(name);
    }

    const feetPos = bot.entity.position;
    const selfCells = new Set([
      `${Math.floor(feetPos.x)},${Math.floor(feetPos.y)},${Math.floor(feetPos.z)}`,
      `${Math.floor(feetPos.x)},${Math.floor(feetPos.y + 1)},${Math.floor(feetPos.z)}`,
    ]);
    let chosen: { name: keyof typeof FACE_VECTORS; vector: Vec3Like; dest: Vec3Like; lookPoint: Vec3Like; existingName: string | null } | null = null;
    let occupied: string | null = null;
    let blockedSight = false;
    for (const name of faceOrder) {
      const vector = FACE_VECTORS[name];
      const dest = { x: refPos.x + vector.x, y: refPos.y + vector.y, z: refPos.z + vector.z };
      if (selfCells.has(`${dest.x},${dest.y},${dest.z}`)) {
        occupied = occupied ?? 'player';
        continue;
      }
      const existing = bot.blockAt(new Vec3(dest.x, dest.y, dest.z));
      const existingData = existing ? this.mcData.blocksByName[existing.name] : undefined;
      const replaceable = !existing
        || existing.name === 'water'
        || existing.name === 'lava'
        || existing.name === 'air'
        || existing.name === 'cave_air'
        || existing.name === 'void_air'
        || existingData?.boundingBox === 'empty';
      if (!replaceable) {
        occupied = occupied ?? (existing?.name ?? 'unknown');
        continue;
      }
      const lookPoint = facePoint(name);
      if (distance(eye, lookPoint) > this.config.limits.max_reach + 0.5) continue;
      if (!this.perception.hasLineOfSightToPoint(lookPoint)) {
        blockedSight = true;
        continue;
      }
      chosen = { name, vector, dest, lookPoint, existingName: existing?.name ?? null };
      break;
    }
    if (!chosen) {
      if (occupied !== null) {
        return this.failure(before, 'place_occupied', {
          block: occupied,
          tried_faces: faceOrder,
          ...(occupied === 'player' ? { note: 'You are standing where the block would go. Move away first.' } : {}),
          ...(blockedSight ? { note_other_faces: 'Other faces were also blocked by line of sight.' } : {}),
        });
      }
      return this.failure(before, 'not_visible', { note: 'No reachable face of that block has clear line of sight.' });
    }
    const choice = chosen;
    try {
      await this.lookAtPoint(bot, choice.lookPoint, ctx);
      await this.humanizer.pause('action', ctx);
      await raceAbort(withTimeout(bot.placeBlock(refBlock, new Vec3(choice.vector.x, choice.vector.y, choice.vector.z)), 8000, 'place_timeout'), ctx);
      await this.humanizer.pause('action', ctx);
      const checkPlaced = (): { changed: boolean; name: string | null; heldAfter: number } => {
        const block = bot.blockAt(new Vec3(choice.dest.x, choice.dest.y, choice.dest.z));
        const name = block?.name ?? null;
        return {
          changed: name !== null && name !== choice.existingName && name !== 'air' && name !== 'cave_air' && name !== 'void_air',
          name,
          heldAfter: this.inventoryCounts(bot)[held.name] ?? 0,
        };
      };
      const heldBefore = before?.inventory[held.name] ?? 0;
      let check = checkPlaced();
      if (!check.changed && check.heldAfter >= heldBefore) {
        await delay(150, ctx);
        check = checkPlaced();
      }
      if (!check.changed && check.heldAfter >= heldBefore) {
        return this.failure(before, 'place_unconfirmed', {
          placed: held.name,
          face: choice.name,
          ...this.withPosition({}, choice.dest),
          note: 'The place request finished, but the block did not appear and no item left the inventory.',
        });
      }
      this.perception.markBlockObserved(choice.dest, check.name ?? held.name);
      return this.finish(before, true, null, {
        placed: held.name,
        face: choice.name,
        verified: check.changed,
        ...this.withPosition({}, choice.dest),
      });
    } catch (error) {
      if (error instanceof Interrupt) throw error;
      const msg = errorMessage(error);
      return this.failure(before, /timeout|timed out/i.test(msg) ? 'place_timeout' : 'place_failed', { detail: msg, face: choice.name });
    }
  }

  async useItem(args: Args, ctx?: JobContext | null): Promise<ActionResult> {
    throwIfInterrupted(ctx);
    const bot = this.bot();
    if (!bot) return this.notConnected();
    const before = this.snapshot();
    const offhand = args.offhand === true;
    const requestedItem = asString(args.item);
    if (requestedItem) {
      const found = (bot.inventory.items() as BotItem[]).find((item) => item.name === requestedItem) ?? null;
      if (!found) return this.failure(before, 'item_not_in_inventory', { item: requestedItem });
      const current = offhand
        ? (bot.inventory?.slots?.[45] as BotItem | null | undefined)
        : (bot.heldItem as BotItem | null);
      if (current?.name !== requestedItem) {
        try {
          await this.humanizer.pause('action', ctx);
          await raceAbort(bot.equip(found, offhand ? 'off-hand' : 'hand'), ctx);
          await this.humanizer.pause('action', ctx);
        } catch (error) {
          if (error instanceof Interrupt) throw error;
          return this.failure(before, 'equip_failed', { detail: errorMessage(error), item: requestedItem });
        }
      }
    }
    const offhandItem = bot.inventory?.slots?.[45] as BotItem | null | undefined;
    const held = offhand ? offhandItem : (bot.heldItem as BotItem | null);
    if (!held) return this.failure(before, offhand ? 'no_offhand_item' : 'no_held_item');
    try {
      await this.humanizer.pause('action', ctx);
      bot.activateItem(offhand);
      try {
        await delay(200, ctx);
      } finally {
        bot.deactivateItem();
      }
      await this.humanizer.pause('action', ctx);
      return this.finish(before, true, null, { used: held.name, hand: offhand ? 'off-hand' : 'hand' });
    } catch (error) {
      if (error instanceof Interrupt) throw error;
      return this.failure(before, 'use_failed', { detail: errorMessage(error) });
    }
  }

  async attack(args: Args, ctx?: JobContext | null): Promise<ActionResult> {
    throwIfInterrupted(ctx);
    const bot = this.bot();
    if (!bot) return this.notConnected();
    const before = this.snapshot();
    const handle = asString(args.handle) ?? asString(args.target);
    if (!handle) return this.failure(before, 'missing_arguments', { needed: ['handle'] });
    let snapshot = this.perception.resolveEntitySnapshot(handle, false);
    let autoTurned = false;
    let lookPoint: Vec3Like;
    if (snapshot) {
      if (snapshot.record.kind === 'item' || snapshot.record.kind === 'other') {
        return this.failure(before, 'invalid_target', { kind: snapshot.record.kind });
      }
      const height = Number((snapshot.entity as BotEntity & { height?: number }).height ?? 1.8);
      lookPoint = {
        x: snapshot.entity.position.x,
        y: snapshot.entity.position.y + Math.max(0.3, height * 0.6),
        z: snapshot.entity.position.z,
      };
    } else {
      const remembered = this.perception.observed.getEntity(handle);
      if (!remembered) return this.failure(before, 'unknown_target');
      if (remembered.kind === 'item' || remembered.kind === 'other') {
        return this.failure(before, 'invalid_target', { kind: remembered.kind });
      }
      lookPoint = { x: remembered.x, y: remembered.y + 0.9, z: remembered.z };
      try {
        await this.lookAtPoint(bot, lookPoint, ctx);
        this.perception.refresh(true);
        autoTurned = true;
        snapshot = this.perception.resolveEntitySnapshot(handle, true);
      } catch (error) {
        if (error instanceof Interrupt) throw error;
      }
      if (!snapshot) {
        return this.failure(before, 'target_not_visible', {
          target: handle,
          note: 'Turned toward the last sighting, but the target is not in sight now. Look around or move closer.',
        });
      }
    }
    const entityName = snapshot.record.name;
    const initialDist = distance(this.eyePosition(bot), lookPoint);
    if (initialDist > this.config.limits.entity_reach + 0.01) {
      return this.failure(before, 'out_of_reach', { distance: round1(initialDist), max: this.config.limits.entity_reach });
    }
    try {
      await this.lookAtPoint(bot, lookPoint, ctx);
      const visible = this.perception.resolveEntitySnapshot(handle, true);
      if (!visible) {
        return this.failure(before, 'target_not_visible', { note: 'The target is out of sight or behind a block.' });
      }
      const centerOf = (entity: BotEntity): Vec3Like => ({
        x: entity.position.x,
        y: entity.position.y + Math.max(0.3, Number((entity as BotEntity & { height?: number }).height ?? 1.8) * 0.6),
        z: entity.position.z,
      });
      let liveCenter = centerOf(visible.entity);
      let liveDist = distance(this.eyePosition(bot), liveCenter);
      if (liveDist > this.config.limits.entity_reach + 0.01) {
        return this.failure(before, 'out_of_reach', { distance: round1(liveDist), max: this.config.limits.entity_reach });
      }
      // Auto-equip the best weapon when one is available.
      const weapon = this.chooseBestTool(bot, null, 'weapon');
      let weaponEquipped: string | null = null;
      if (weapon.item && bot.heldItem?.name !== weapon.item.name) {
        try {
          await raceAbort(bot.equip(weapon.item, 'hand'), ctx);
          weaponEquipped = weapon.item.name;
        } catch (error) {
          if (error instanceof Interrupt) throw error;
        }
      }
      // Re-aim at the live position after equipping, then attack.
      await this.lookAtPoint(bot, liveCenter, ctx);
      const targetNow = this.perception.resolveEntitySnapshot(handle, true);
      if (!targetNow) {
        return this.failure(before, 'target_not_visible', { note: 'The target moved out of sight before the attack.' });
      }
      liveCenter = centerOf(targetNow.entity);
      liveDist = distance(this.eyePosition(bot), liveCenter);
      if (liveDist > this.config.limits.entity_reach + 0.01) {
        return this.failure(before, 'out_of_reach', { distance: round1(liveDist), max: this.config.limits.entity_reach });
      }
      await this.humanizer.attackCooldown(this.lastAttackAt, ctx);
      await this.humanizer.pause('action', ctx);
      bot.attack(targetNow.entity);
      this.lastAttackAt = Date.now();
      await this.humanizer.pause('action', ctx);
      return this.finish(before, true, null, {
        target: handle,
        entity: entityName,
        weapon: bot.heldItem?.name ?? null,
        ...(weaponEquipped ? { equipped_weapon: weaponEquipped } : {}),
        ...(autoTurned ? { auto_turned: true } : {}),
      });
    } catch (error) {
      if (error instanceof Interrupt) throw error;
      return this.failure(before, 'attack_failed', { detail: errorMessage(error) });
    }
  }

  async selectHotbar(args: Args, ctx?: JobContext | null): Promise<ActionResult> {
    throwIfInterrupted(ctx);
    const bot = this.bot();
    if (!bot) return this.notConnected();
    const before = this.snapshot();
    const slot = asNumber(args.slot);
    if (slot === null || !Number.isInteger(slot) || slot < 1 || slot > 9) {
      return this.failure(before, 'invalid_slot', { min: 1, max: 9 });
    }
    try {
      await this.humanizer.pause('action', ctx);
      bot.setQuickBarSlot(slot - 1);
      await this.humanizer.pause('action', ctx);
      const raw = this.perception.rawStatus();
      return this.finish(before, true, null, { selected_slot: slot, held_item: raw?.heldItem ?? null });
    } catch (error) {
      if (error instanceof Interrupt) throw error;
      return this.failure(before, 'select_failed', { detail: errorMessage(error) });
    }
  }

  async chat(args: Args, ctx?: JobContext | null): Promise<ActionResult> {
    throwIfInterrupted(ctx);
    const bot = this.bot();
    if (!bot) return this.notConnected();
    const before = this.snapshot();
    const rawMessage = args.message;
    if (typeof rawMessage !== 'string') return this.failure(before, 'invalid_message');
    const message = rawMessage.trim();
    if (!message) return this.failure(before, 'empty_message');
    if (message.startsWith('/')) return this.failure(before, 'commands_forbidden', { note: 'This bot is a normal player client and cannot run server commands.' });
    if (message.length > this.config.limits.chat_length) {
      return this.failure(before, 'message_too_long', { max: this.config.limits.chat_length });
    }
    if (/[\r\n]/.test(message)) return this.failure(before, 'invalid_message', { note: 'Chat must be one line.' });
    try {
      await this.humanizer.pause('action', ctx);
      bot.chat(message);
      await this.humanizer.pause('action', ctx);
      return this.finish(before, true, null, { sent: message });
    } catch (error) {
      if (error instanceof Interrupt) throw error;
      return this.failure(before, 'chat_failed', { detail: errorMessage(error) });
    }
  }

  async wait(args: Args, ctx?: JobContext | null): Promise<ActionResult> {
    throwIfInterrupted(ctx);
    if (!this.bot()) return this.notConnected();
    const before = this.snapshot();
    const ms = asNumber(args.ms) ?? 1000;
    if (ms < 0 || ms > this.config.limits.max_wait_ms) {
      return this.failure(before, 'invalid_duration', { min: 0, max: this.config.limits.max_wait_ms });
    }
    await delay(ms, ctx);
    return this.finish(before, true, null, { waited_ms: ms });
  }

  // ---------- Containers ----------

  private windowSnapshot(window: BotWindow): Record<string, unknown> {
    const slots = (window.slots ?? []) as Array<{ name?: string; count?: number } | null>;
    const inventoryStart = Number((window as unknown as { inventoryStart?: number }).inventoryStart ?? Math.max(0, slots.length - 36));
    const items: Array<{ slot: number; name: string; count: number }> = [];
    for (let i = 0; i < slots.length; i += 1) {
      const item = slots[i];
      if (item?.name && item.count) items.push({ slot: i, name: item.name, count: item.count });
    }
    return {
      window_type: String((window as unknown as { type?: string; name?: string }).type ?? (window as unknown as { name?: string }).name ?? 'container'),
      total_slots: slots.length,
      inventory_start: inventoryStart,
      container_slots: inventoryStart,
      slots: items,
    };
  }

  private containerContents(window: BotWindow): ContainerItem[] {
    const slots = (window.slots ?? []) as Array<{ name?: string; count?: number } | null>;
    const inventoryStart = Number((window as unknown as { inventoryStart?: number }).inventoryStart ?? Math.max(0, slots.length - 36));
    const counts = new Map<string, number>();
    for (let i = 0; i < Math.min(inventoryStart, slots.length); i += 1) {
      const item = slots[i];
      if (item?.name && item.count) counts.set(item.name, (counts.get(item.name) ?? 0) + item.count);
    }
    return [...counts.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => a.name.localeCompare(b.name));
  }

  private async rememberWindow(window: BotWindow): Promise<void> {
    if (!this.openContainerPos) return;
    try {
      await this.memory.setContainer({
        dimension: this.perception.dimension(),
        position: this.openContainerPos,
        items: this.containerContents(window),
      });
    } catch (error) {
      logger.debug('Failed to update container memory', errorMessage(error));
    }
  }

  async openContainer(args: Args, ctx?: JobContext | null): Promise<ActionResult> {
    throwIfInterrupted(ctx);
    const bot = this.bot();
    if (!bot) return this.notConnected();
    const before = this.snapshot();
    const resolved = this.resolveBlockTarget(args.target);
    if (!resolved.ok) return this.failure(before, resolved.reason);
    const pos = resolved.pos;
    const eye = this.eyePosition(bot);
    const center = this.blockCenter(pos);
    const dist = distance(eye, center);
    if (dist > this.config.limits.max_reach + 0.01) return this.failure(before, 'out_of_reach', { distance: round1(dist), max: this.config.limits.max_reach });
    const block = bot.blockAt(new Vec3(pos.x, pos.y, pos.z));
    if (!block) return this.failure(before, 'block_not_loaded');
    const name = block.name;
    const isContainer = CONTAINER_BLOCKS.has(name) || name.endsWith('_shulker_box');
    if (!isContainer) return this.failure(before, 'not_a_container', { block: name });
    if (bot.currentWindow) return this.failure(before, 'window_already_open', { suggest: 'Close the open window first.' });
    if (!this.perception.hasLineOfSightToBlock(pos)) {
      return this.failure(before, 'not_visible', { note: 'Line of sight to the container is blocked.' });
    }
    try {
      await this.lookAtPoint(bot, center, ctx);
      await this.humanizer.pause('container', ctx);
      const window = await raceAbort(withTimeout(bot.openContainer(block), 8000, 'container_timeout'), ctx);
      this.openContainerPos = pos;
      await this.rememberWindow(window);
      this.events.emit('container_opened', { block: name, items: this.containerContents(window) });
      return this.finish(before, true, null, { opened: name, ...this.withPosition({}, pos), window: this.windowSnapshot(window) });
    } catch (error) {
      if (error instanceof Interrupt) throw error;
      return this.failure(before, 'container_open_failed', { detail: errorMessage(error) });
    }
  }

  async windowClick(args: Args, ctx?: JobContext | null): Promise<ActionResult> {
    throwIfInterrupted(ctx);
    const bot = this.bot();
    if (!bot) return this.notConnected();
    const before = this.snapshot();
    const window = bot.currentWindow;
    if (!window) return this.failure(before, 'no_open_window');
    const slot = asNumber(args.slot);
    const button = asNumber(args.button) ?? 0;
    const mode = asNumber(args.mode) ?? 0;
    const slots = (window.slots ?? []) as unknown[];
    if (slot === null || !Number.isInteger(slot) || slot < 0 || slot >= slots.length) {
      return this.failure(before, 'invalid_slot', { min: 0, max: Math.max(0, slots.length - 1) });
    }
    if (button !== 0 && button !== 1) return this.failure(before, 'invalid_button', { allowed: [0, 1] });
    if (mode !== 0 && mode !== 1) return this.failure(before, 'invalid_click_mode', { allowed: [0, 1], note: '0 = normal click, 1 = shift click' });
    try {
      await this.humanizer.pause('container', ctx);
      await raceAbort(withTimeout(bot.clickWindow(slot, button, mode), 5000, 'click_timeout'), ctx);
      await this.humanizer.pause('container', ctx);
      const current = bot.currentWindow;
      if (current) await this.rememberWindow(current);
      return this.finish(before, true, null, {
        clicked_slot: slot,
        ...(current ? { window: this.windowSnapshot(current) } : { window: null, note: 'Window closed.' }),
      });
    } catch (error) {
      if (error instanceof Interrupt) throw error;
      const msg = errorMessage(error);
      return this.failure(before, /timeout|timed out/i.test(msg) ? 'click_timeout' : 'click_failed', { detail: msg });
    }
  }

  async closeContainer(_args: Args = {}, ctx?: JobContext | null): Promise<ActionResult> {
    throwIfInterrupted(ctx);
    const bot = this.bot();
    if (!bot) return this.notConnected();
    const before = this.snapshot();
    const window = bot.currentWindow;
    if (!window) return this.failure(before, 'no_open_window');
    try {
      await this.rememberWindow(window);
      bot.closeWindow(window);
      this.openContainerPos = null;
      return this.finish(before, true, null, { closed: true });
    } catch (error) {
      if (error instanceof Interrupt) throw error;
      return this.failure(before, 'close_failed', { detail: errorMessage(error) });
    }
  }

  async takeFromContainer(args: Args, ctx?: JobContext | null): Promise<ActionResult> {
    throwIfInterrupted(ctx);
    const bot = this.bot();
    if (!bot) return this.notConnected();
    const before = this.snapshot();
    if (!bot.currentWindow && args.target !== undefined && args.target !== null) {
      const opened = await this.openContainer({ target: args.target }, ctx);
      if (!opened.ok) {
        return this.failure(before, String(opened.reason ?? 'container_open_failed'), {
          ...(opened.detail ? { detail: opened.detail } : {}),
          target: args.target,
        });
      }
    }
    if (!bot.currentWindow) {
      return this.failure(before, 'no_open_window', { note: 'Call open_container first, or pass target to open it.' });
    }
    const itemFilter = asString(args.item);
    const maxCount = asNumber(args.count);
    if (maxCount !== null && (!Number.isInteger(maxCount) || maxCount < 1 || maxCount > 2304)) {
      return this.failure(before, 'invalid_count', { min: 1, max: 2304 });
    }
    const invBefore = this.inventoryCounts(bot);
    let matched = false;
    let closed = false;
    let lastSig = this.inventorySignature(bot);
    let totalMoved = 0;
    try {
      await this.humanizer.pause('container', ctx);
      for (let guard = 0; guard < 80; guard += 1) {
        throwIfInterrupted(ctx);
        const current = bot.currentWindow;
        if (!current) {
          closed = true;
          break;
        }
        if (maxCount !== null && totalMoved >= maxCount) break;
        const start = this.windowInventoryStart(current);
        const slots = (current.slots ?? []) as Array<{ name?: string; count?: number } | null>;
        let slotIndex = -1;
        for (let i = 0; i < Math.min(start, slots.length); i += 1) {
          const item = slots[i];
          if (!item?.name || !item.count) continue;
          if (itemFilter && item.name !== itemFilter) continue;
          slotIndex = i;
          break;
        }
        if (slotIndex < 0) break;
        matched = true;
        await raceAbort(withTimeout(bot.clickWindow(slotIndex, 0, 1), 5000, 'click_timeout'), ctx);
        const sig = this.inventorySignature(bot);
        if (sig === lastSig) break;
        lastSig = sig;
        totalMoved = this.inventoryGained(invBefore, this.inventoryCounts(bot));
      }
      await this.humanizer.pause('container', ctx);
      const now = bot.currentWindow;
      if (closed || !now) {
        return this.failure(before, 'window_closed', { moved_total: totalMoved, note: 'The container window closed before taking finished.' });
      }
      await this.rememberWindow(now);
      if (totalMoved === 0) {
        if (!matched) {
          return itemFilter
            ? this.failure(before, 'item_not_in_container', { item: itemFilter })
            : this.failure(before, 'container_empty');
        }
        return this.failure(before, 'inventory_full', { note: 'No items moved; the inventory may be full.' });
      }
      return this.finish(before, true, null, {
        action: 'taken',
        item: itemFilter ?? 'any',
        moved: this.inventoryPositiveDelta(invBefore, this.inventoryCounts(bot)),
        moved_total: totalMoved,
        ...(maxCount !== null && totalMoved > maxCount ? { note: 'Whole stacks are moved, so more than count may be taken.' } : {}),
        window: this.windowSnapshot(now),
      });
    } catch (error) {
      if (error instanceof Interrupt) throw error;
      const msg = errorMessage(error);
      return this.failure(before, /timeout|timed out/i.test(msg) ? 'click_timeout' : 'container_take_failed', { detail: msg, moved_total: totalMoved });
    }
  }

  async putToContainer(args: Args, ctx?: JobContext | null): Promise<ActionResult> {
    throwIfInterrupted(ctx);
    const bot = this.bot();
    if (!bot) return this.notConnected();
    const before = this.snapshot();
    const itemFilter = asString(args.item);
    if (!itemFilter) return this.failure(before, 'missing_arguments', { needed: ['item'] });
    const maxCount = asNumber(args.count);
    if (maxCount !== null && (!Number.isInteger(maxCount) || maxCount < 1 || maxCount > 2304)) {
      return this.failure(before, 'invalid_count', { min: 1, max: 2304 });
    }
    if (!bot.currentWindow && args.target !== undefined && args.target !== null) {
      const opened = await this.openContainer({ target: args.target }, ctx);
      if (!opened.ok) {
        return this.failure(before, String(opened.reason ?? 'container_open_failed'), {
          ...(opened.detail ? { detail: opened.detail } : {}),
          target: args.target,
        });
      }
    }
    if (!bot.currentWindow) {
      return this.failure(before, 'no_open_window', { note: 'Call open_container first, or pass target to open it.' });
    }
    const invBefore = this.inventoryCounts(bot);
    if ((invBefore[itemFilter] ?? 0) <= 0) return this.failure(before, 'item_not_in_inventory', { item: itemFilter });
    let matched = false;
    let closed = false;
    let lastSig = this.inventorySignature(bot);
    let totalMoved = 0;
    try {
      await this.humanizer.pause('container', ctx);
      for (let guard = 0; guard < 80; guard += 1) {
        throwIfInterrupted(ctx);
        const current = bot.currentWindow;
        if (!current) {
          closed = true;
          break;
        }
        if (maxCount !== null && totalMoved >= maxCount) break;
        const start = this.windowInventoryStart(current);
        const slots = (current.slots ?? []) as Array<{ name?: string; count?: number } | null>;
        let slotIndex = -1;
        for (let i = start; i < slots.length; i += 1) {
          const item = slots[i];
          if (!item?.name || !item.count) continue;
          if (item.name !== itemFilter) continue;
          slotIndex = i;
          break;
        }
        if (slotIndex < 0) break;
        matched = true;
        await raceAbort(withTimeout(bot.clickWindow(slotIndex, 0, 1), 5000, 'click_timeout'), ctx);
        const sig = this.inventorySignature(bot);
        if (sig === lastSig) break;
        lastSig = sig;
        totalMoved = this.inventoryLost(invBefore, this.inventoryCounts(bot));
      }
      await this.humanizer.pause('container', ctx);
      const now = bot.currentWindow;
      if (closed || !now) {
        return this.failure(before, 'window_closed', { moved_total: totalMoved, note: 'The container window closed before putting finished.' });
      }
      await this.rememberWindow(now);
      if (totalMoved === 0) {
        if (!matched) return this.failure(before, 'item_not_in_inventory', { item: itemFilter });
        return this.failure(before, 'container_full', { note: 'No items moved; the container may be full.' });
      }
      return this.finish(before, true, null, {
        action: 'put',
        item: itemFilter,
        moved: this.inventoryNegativeDelta(invBefore, this.inventoryCounts(bot)),
        moved_total: totalMoved,
        ...(maxCount !== null && totalMoved > maxCount ? { note: 'Whole stacks are moved, so more than count may be moved.' } : {}),
        window: this.windowSnapshot(now),
      });
    } catch (error) {
      if (error instanceof Interrupt) throw error;
      const msg = errorMessage(error);
      return this.failure(before, /timeout|timed out/i.test(msg) ? 'click_timeout' : 'container_put_failed', { detail: msg, moved_total: totalMoved });
    }
  }

  // ---------- Trusted built-ins ----------

  private async resolveGotoTarget(target: unknown): Promise<
    | {
        ok: true;
        kind: 'entity' | 'block' | 'waypoint' | 'position';
        entityHandle: string | null;
        destination: Vec3Like;
        lookPoint: Vec3Like;
        label: string;
        goalRange: number;
      }
    | { ok: false; reason: string }
  > {
    if (typeof target === 'string') {
      if (target.startsWith('mob_')) {
        const snap = this.perception.resolveEntitySnapshot(target, false);
        if (!snap) {
          return { ok: false, reason: this.perception.observed.getEntity(target) ? 'target_not_visible' : 'unknown_target' };
        }
        const height = Number((snap.entity as BotEntity & { height?: number }).height ?? 1.8);
        const p = snap.entity.position;
        return {
          ok: true,
          kind: 'entity',
          entityHandle: target,
          destination: { x: p.x, y: p.y, z: p.z },
          lookPoint: { x: p.x, y: p.y + Math.max(0.3, height * 0.6), z: p.z },
          label: `entity:${snap.record.name}`,
          goalRange: 2,
        };
      }
      if (target.startsWith('blk_')) {
        const resolved = this.resolveBlockTarget(target);
        if (!resolved.ok) return resolved;
        return {
          ok: true,
          kind: 'block',
          entityHandle: null,
          destination: resolved.pos,
          lookPoint: this.blockCenter(resolved.pos),
          label: `block:${target}`,
          goalRange: 1.5,
        };
      }
      const wp = await this.memory.getWaypoint(target.toLowerCase());
      if (!wp) return { ok: false, reason: 'waypoint_not_found' };
      return {
        ok: true,
        kind: 'waypoint',
        entityHandle: null,
        destination: wp.position,
        lookPoint: this.blockCenter(wp.position),
        label: `waypoint:${wp.name}`,
        goalRange: 1,
      };
    }
    if (isFiniteVec(target)) {
      const destination = { x: Math.floor(target.x), y: Math.floor(target.y), z: Math.floor(target.z) };
      return {
        ok: true,
        kind: 'position',
        entityHandle: null,
        destination,
        lookPoint: this.blockCenter(destination),
        label: 'position',
        goalRange: 1,
      };
    }
    return { ok: false, reason: 'invalid_target' };
  }

  private goalIsKnown(destination: Vec3Like, entityVisible: boolean, isBlockHandle: boolean): boolean {
    if (entityVisible) return true;
    const dim = this.perception.dimension();
    if (isBlockHandle) {
      if (this.perception.observed.getBlock(dim, destination.x, destination.y, destination.z)) return true;
      if (this.perception.isBlockVisibleNow(destination)) return true;
    }
    if (this.perception.observed.hasNearbyBlock(dim, destination, 2)) return true;
    if (this.perception.isBlockVisibleNow(destination)) return true;
    if (this.perception.isBlockVisibleNow({ x: destination.x, y: destination.y - 1, z: destination.z })) return true;
    if (this.perception.isBlockVisibleNow({ x: destination.x, y: destination.y + 1, z: destination.z })) return true;
    return false;
  }

  private configureMovements(bot: Bot, openDoors = true): MovementsInstance {
    const movements = new Movements(bot);
    movements.canDig = false;
    movements.allow1by1towers = false;
    movements.allowFreeMotion = false;
    movements.allowParkour = false;
    movements.allowSprinting = true;
    movements.canOpenDoors = openDoors;
    movements.scafoldingBlocks = [];
    movements.maxDropDown = 3;
    const registry = bot.registry as unknown as { blocksByName?: Record<string, { id: number } | undefined> };
    for (const name of ['lava', 'flowing_lava', 'fire', 'soul_fire', 'magma_block', 'sweet_berry_bush', 'cactus', 'powder_snow', 'campfire', 'soul_campfire', 'wither_rose']) {
      const block = registry.blocksByName?.[name];
      if (block) movements.blocksToAvoid.add(block.id);
    }
    return movements;
  }

  private pathfinder(bot: Bot): PathfinderLike | null {
    return (bot as unknown as { pathfinder?: PathfinderLike }).pathfinder ?? null;
  }

  private stopPathfinder(bot: Bot): void {
    const pf = this.pathfinder(bot);
    if (!pf) return;
    try {
      // stop() then setGoal(null): resetPath calls stop() and clears the
      // stopPathing flag, so the next goto starts clean.
      pf.stop();
      pf.setGoal(null);
      bot.clearControlStates();
    } catch {
      // no-op
    }
  }

  private isInteractiveBlock(name: string): boolean {
    if (CONTAINER_BLOCKS.has(name)) return true;
    if (INTERACTIVE_BLOCK_NAMES.has(name)) return true;
    return name.endsWith('_bed')
      || name.endsWith('_door')
      || name.endsWith('_sign')
      || name.endsWith('_shulker_box')
      || name.endsWith('_trapdoor')
      || name.endsWith('_fence_gate');
  }

  /** Run the pathfinder to a goal, stopping cleanly after repeated stuck resets. */
  private async travelToGoal(
    bot: Bot,
    goal: unknown,
    timeoutMs: number,
    ctx?: JobContext | null,
  ): Promise<{ ok: boolean; detail: string | null; stuckResets: number }> {
    const pf = this.pathfinder(bot);
    if (!pf) return { ok: false, detail: 'pathfinder_unavailable', stuckResets: 0 };
    let stuckResets = 0;
    let lastStuckPos: Vec3 | null = null;
    const onAbort = (): void => this.stopPathfinder(bot);
    const onPathReset = (reason: unknown): void => {
      // Pathfinder resets a stuck path and re-plans on the next tick. Allow a
      // few re-plans at the same spot (for example a hill step the bot needs
      // to jump); stop only after repeated stuck resets without progress.
      if (reason !== 'stuck') return;
      const p = bot.entity.position;
      if (!lastStuckPos || distance(p, lastStuckPos) > 1.0) {
        lastStuckPos = p.clone();
        stuckResets = 1;
        return;
      }
      stuckResets += 1;
      if (stuckResets > 2) {
        try {
          pf.stop();
          pf.setGoal(null);
        } catch {
          // no-op
        }
      }
    };
    if (ctx) ctx.signal.addEventListener('abort', onAbort, { once: true });
    bot.on('path_reset' as never, onPathReset as never);
    try {
      await raceAbort(withTimeout(pf.goto(goal as never), timeoutMs, 'goto_timeout'), ctx);
      return { ok: true, detail: null, stuckResets };
    } catch (error) {
      this.stopPathfinder(bot);
      if (error instanceof Interrupt) throw error;
      return { ok: false, detail: errorMessage(error), stuckResets };
    } finally {
      if (ctx) ctx.signal.removeEventListener('abort', onAbort);
      bot.removeListener('path_reset' as never, onPathReset as never);
    }
  }

  async goto(args: Args, ctx?: JobContext | null): Promise<ActionResult> {
    throwIfInterrupted(ctx);
    const bot = this.bot();
    if (!bot) return this.notConnected();
    const before = this.snapshot();
    const resolved = await this.resolveGotoTarget(args.target);
    if (!resolved.ok) return this.failure(before, resolved.reason);
    const extraRange = asNumber(args.range);
    const range = Math.max(0, Math.min(8, extraRange ?? resolved.goalRange));
    const openDoors = args.open_doors !== false;
    const isBlockHandle = resolved.kind === 'block';
    let followEntity: unknown = null;
    if (resolved.entityHandle) {
      await this.lookAtPoint(bot, resolved.lookPoint, ctx);
      const visible = this.perception.resolveEntitySnapshot(resolved.entityHandle, true);
      if (!visible) {
        return this.failure(before, 'target_not_visible', { target: resolved.label });
      }
      followEntity = visible.entity;
    }
    if (!this.goalIsKnown(resolved.destination, Boolean(resolved.entityHandle), isBlockHandle)) {
      // For a position or waypoint, turn toward it and refresh what we can see
      // before saying it is unknown.
      if (resolved.kind === 'position' || resolved.kind === 'waypoint') {
        await this.lookAtPoint(bot, resolved.lookPoint, ctx);
        this.perception.refresh(true);
      }
      if (!this.goalIsKnown(resolved.destination, Boolean(resolved.entityHandle), isBlockHandle)) {
        return this.failure(before, 'goal_not_observed', {
          note: 'goto only accepts goals in the observed map or in the current view. Look toward the place first, or use a known waypoint.',
        });
      }
    }
    // A block that is already within reach and sight needs no walking. This
    // also covers blocks directly above or below the bot, where pathfinder
    // goals around the block itself can be unreachable or misleading. Report
    // reached only when the block is inside the requested range; otherwise say
    // it is already in dig reach and let the caller dig from here.
    if (resolved.kind === 'block') {
      const center = this.blockCenter(resolved.destination);
      const dist = distance(this.eyePosition(bot), center);
      if (dist <= this.config.limits.max_reach + 0.01 && this.perception.hasLineOfSightToBlock(resolved.destination)) {
        const remaining = distance(bot.entity.position, resolved.destination);
        const withinRange = remaining <= range + 0.01;
        try {
          if (withinRange && dist > 0.75) await this.lookAtPoint(bot, center, ctx);
        } catch (error) {
          if (error instanceof Interrupt) throw error;
        }
        return this.finish(before, true, null, {
          target: resolved.label,
          reached: withinRange,
          already_in_reach: true,
          in_dig_reach: true,
          within_requested_range: withinRange,
          remaining_blocks: round1(remaining),
          ...(withinRange
            ? {}
            : { note: `The block is already within dig reach and line of sight. You can dig it from here; no walk is needed. It is not within the requested range of ${range}.` }),
          open_doors: openDoors,
        });
      }
    }
    const pf = this.pathfinder(bot);
    if (!pf) return this.failure(before, 'pathfinder_unavailable');
    const movements = this.configureMovements(bot, openDoors);
    pf.setMovements(movements);
    pf.thinkTimeout = 5000;
    pf.tickTimeout = 40;
    pf.searchRadius = 48;
    const destination = resolved.destination;
    const destFloored = new Vec3(Math.floor(destination.x), Math.floor(destination.y), Math.floor(destination.z));
    const maxReach = this.config.limits.max_reach;
    const targetAbove = resolved.kind === 'block' && this.blockCenter(destination).y > this.eyePosition(bot).y;
    const liveBlockName = resolved.kind === 'block' ? bot.blockAt(destFloored)?.name ?? null : null;
    const interactive = Boolean(liveBlockName && this.isInteractiveBlock(liveBlockName));
    // Blocks use GoalLookAtBlock: it finds a walkable cell with clear line of
    // sight and reach, instead of requiring the bot's feet next to the block.
    // Tables, containers, and beds first try GoalGetToBlock (stand adjacent).
    const makeBlockGoal = (touch: boolean): unknown => (touch
      ? new goals.GoalGetToBlock(destFloored.x, destFloored.y, destFloored.z)
      : new goals.GoalLookAtBlock(destFloored, bot.world, { reach: maxReach + 0.5, entityHeight: 1.6 }));
    const attempts: unknown[] = [];
    if (followEntity) {
      attempts.push(new goals.GoalFollow(followEntity as never, Math.max(0.8, range)));
    } else if (resolved.kind === 'block') {
      if (interactive) attempts.push(makeBlockGoal(true));
      attempts.push(makeBlockGoal(false));
    } else {
      attempts.push(new goals.GoalNear(destFloored.x, destFloored.y, destFloored.z, range));
    }
    const timeoutMs = Math.min(30000, Math.max(8000, Math.round(distance(bot.entity.position, destination) * 1200 + 5000)));
    const evaluate = (candidate: unknown) => {
      const now = bot.entity.position;
      const liveEntity = resolved.entityHandle ? this.perception.resolveEntitySnapshot(resolved.entityHandle, false) : null;
      const goalPos: Vec3Like = liveEntity ? liveEntity.entity.position : destination;
      const remaining = distance(now, goalPos);
      const isEnd = (p: Vec3): boolean => (candidate as unknown as { isEnd(node: unknown): boolean }).isEnd(p);
      const floored = now.floored();
      const atNode = isEnd(floored) || isEnd(floored.offset(0, 1, 0));
      const inDigReach = resolved.kind === 'block'
        && distance(this.eyePosition(bot), this.blockCenter(destination)) <= maxReach + 0.01
        && this.perception.hasLineOfSightToBlock(destination);
      const withinRange = distance(now, destination) <= range + 0.01;
      const arrived = followEntity
        ? atNode || remaining <= range + 0.5
        : resolved.kind === 'block'
          ? atNode || inDigReach
          : atNode || remaining <= range + 0.75;
      return { now, liveEntity, remaining, inDigReach, withinRange, arrived };
    };
    const noPathFailure = (detail: string | null, stuckResets: number): ActionResult => {
      const here = bot.entity.position;
      const remaining = distance(here, destination);
      const inDigReach = resolved.kind === 'block'
        && distance(this.eyePosition(bot), this.blockCenter(destination)) <= maxReach + 0.01
        && this.perception.hasLineOfSightToBlock(destination);
      return this.failure(before, 'no_path', {
        ...(detail ? { detail } : {}),
        target: resolved.label,
        remaining_blocks: round1(remaining),
        search_radius: 48,
        open_doors: openDoors,
        ...(targetAbove ? { above: true } : {}),
        ...(inDigReach ? { in_dig_reach: true } : {}),
        ...(stuckResets > 0 ? { stuck_resets: stuckResets } : {}),
        note: resolved.entityHandle
          ? 'The target may have moved out of reach or behind an obstacle.'
          : inDigReach
            ? 'The block is already within dig reach and line of sight. You can dig it from here; no walk is needed.'
            : targetAbove
              ? 'The block is above you and no walkable position is within reach. Move to a higher place beside it, or use pillar_up to build up to it first.'
              : 'No route was found from here to the goal. Try a closer visible spot, another observed handle, or a waypoint.',
        ...(this.config.perception.mode !== 'strict'
          ? { position: roundVec(here, 1), bot_position: roundVec(here, 1), goal_position: roundVec(destination, 1) }
          : {}),
      });
    };
    let travel: { ok: boolean; detail: string | null; stuckResets: number } = { ok: false, detail: null, stuckResets: 0 };
    let evalResult: ReturnType<typeof evaluate> | null = null;
    try {
      for (const candidate of attempts) {
        throwIfInterrupted(ctx);
        this.stopPathfinder(bot);
        travel = await this.travelToGoal(bot, candidate, timeoutMs, ctx);
        if (!travel.ok) continue;
        evalResult = evaluate(candidate);
        if (evalResult.arrived) break;
        this.stopPathfinder(bot);
      }
    } catch (error) {
      this.stopPathfinder(bot);
      if (error instanceof Interrupt) throw error;
      return this.failure(before, 'goto_failed', { detail: errorMessage(error), target: resolved.label });
    }
    if (!travel.ok || !evalResult || !evalResult.arrived) {
      this.stopPathfinder(bot);
      if (travel.detail === 'pathfinder_unavailable') return this.failure(before, 'pathfinder_unavailable');
      const detail = travel.ok ? (travel.detail ?? 'goto ended outside the goal') : (travel.detail ?? 'no_path');
      if (!/no path|noPath|timeout|timed out|stuck|stopped|goal was changed|outside the goal/i.test(detail)) {
        return this.failure(before, 'goto_failed', { detail, target: resolved.label });
      }
      return noPathFailure(detail, travel.stuckResets);
    }
    const { liveEntity, remaining, inDigReach, withinRange } = evalResult;
    try {
      bot.clearControlStates();
    } catch {
      // no-op
    }
    const lookPoint: Vec3Like = liveEntity
      ? {
          x: liveEntity.entity.position.x,
          y: liveEntity.entity.position.y + Math.max(0.3, Number((liveEntity.entity as BotEntity & { height?: number }).height ?? 1.8) * 0.6),
          z: liveEntity.entity.position.z,
        }
      : resolved.lookPoint;
    // Face the destination on arrival so the next action does not start blind.
    if (distance(this.eyePosition(bot), lookPoint) > 0.75) {
      try {
        await this.lookAtPoint(bot, lookPoint, ctx);
      } catch (error) {
        if (error instanceof Interrupt) throw error;
      }
    }
    return this.finish(before, true, null, {
      target: resolved.label,
      reached: resolved.kind === 'block' ? withinRange : true,
      ...(resolved.kind === 'block' ? { in_dig_reach: inDigReach, within_requested_range: withinRange } : {}),
      remaining_blocks: round1(remaining),
      ...(resolved.entityHandle ? { followed: true } : {}),
      open_doors: openDoors,
    });
  }

  private inventorySignature(bot: Bot): string {
    const counts = this.inventoryCounts(bot);
    return JSON.stringify(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
  }

  async collectDrops(args: Args, ctx?: JobContext | null): Promise<ActionResult> {
    throwIfInterrupted(ctx);
    const bot = this.bot();
    if (!bot) return this.notConnected();
    const before = this.snapshot();
    const radius = asNumber(args.radius) ?? 8;
    if (radius <= 0 || radius > 16) return this.failure(before, 'invalid_radius', { min: 0.5, max: 16 });
    if (this.freeInventorySlots(bot) === 0) {
      return this.failure(before, 'inventory_full', { note: 'All 36 inventory slots are full. Store or drop items before collecting drops.' });
    }
    let collected = 0;
    const attempted = new Set<string>();
    const skipped: Array<{ handle: string; reason: string; detail?: string }> = [];
    const deadline = Date.now() + 45000;
    try {
      for (let round = 0; round < 12; round += 1) {
        throwIfInterrupted(ctx);
        if (Date.now() >= deadline || this.freeInventorySlots(bot) === 0) break;
        this.perception.refresh(true);
        const records = this.perception.observed.listEntities(this.perception.dimension(), { limit: 60 });
        const candidates = records
          .filter((r) => r.kind === 'item'
            && distance(bot.entity.position, r) <= radius
            && !attempted.has(r.handle)
            && (r.in_view || r.last_seen_ago_s <= 10))
          .sort((a, b) => distance(bot.entity.position, a) - distance(bot.entity.position, b));
        const candidate = candidates[0];
        if (!candidate) break;
        attempted.add(candidate.handle);
        const snap = this.perception.resolveEntitySnapshot(candidate.handle, false);
        if (!snap) {
          skipped.push({ handle: candidate.handle, reason: 'not_found' });
          continue;
        }
        const outcome = await this.pickUpDrop(bot, candidate.handle, snap.rawId, ctx);
        if (outcome.collected) collected += 1;
        else {
          skipped.push({
            handle: candidate.handle,
            reason: outcome.reason ?? 'not_picked_up',
            ...(outcome.detail ? { detail: outcome.detail } : {}),
          });
        }
        this.perception.refresh(true);
      }
      const reasonSummary = this.skippedSummary(skipped);
      const summary = collected === 0 && skipped.length === 0
        ? 'No visible dropped items found nearby.'
        : collected === 0
          ? `Could not pick up ${skipped.length} dropped item stack(s) (${reasonSummary}).`
          : `Collected ${collected} dropped item stack(s).${skipped.length > 0 ? ` Skipped ${skipped.length} drop(s) (${reasonSummary}).` : ''}`;
      return this.finish(before, true, null, {
        collected,
        skipped: skipped.length,
        ...(skipped.length > 0 ? { skipped_targets: skipped.slice(0, 5) } : {}),
        note: summary,
      });
    } catch (error) {
      if (error instanceof Interrupt) throw error;
      return this.failure(before, 'collect_failed', { detail: errorMessage(error), collected });
    }
  }

  private skippedSummary(skipped: Array<{ reason: string }>): string {
    const counts = new Map<string, number>();
    for (const item of skipped) counts.set(item.reason, (counts.get(item.reason) ?? 0) + 1);
    return [...counts.entries()].map(([reason, count]) => `${reason} x${count}`).join(', ');
  }

  /**
   * Walk to a dropped item with the A* pathfinder (it routes around trees,
   * walls, and steps), then wait for the pickup. Tries a nearby standing spot
   * first, then a slightly wider one, and nudges toward the drop if needed.
   */
  private async pickUpDrop(
    bot: Bot,
    handle: string,
    rawId: number,
    ctx?: JobContext | null,
  ): Promise<{ collected: boolean; reason?: string; detail?: string }> {
    const pf = this.pathfinder(bot);
    if (!pf) return { collected: false, reason: 'pathfinder_unavailable' };
    const invBefore = this.inventorySignature(bot);
    const picked = (): boolean => !bot.entities?.[rawId] || this.inventorySignature(bot) !== invBefore;
    const liveEntity = (): BotEntity | null => {
      const entity = bot.entities?.[rawId] ?? null;
      return entity && entity.position ? entity : null;
    };
    const waitForPickup = async (ms: number): Promise<boolean> => {
      const until = Date.now() + ms;
      while (Date.now() < until) {
        if (picked()) return true;
        await delay(100, ctx);
      }
      return picked();
    };
    const refreshPos = (): Vec3 => {
      const entity = liveEntity();
      if (entity) return entity.position.clone();
      const record = this.perception.observed.getEntity(handle);
      return new Vec3(record?.x ?? bot.entity.position.x, record?.y ?? bot.entity.position.y, record?.z ?? bot.entity.position.z);
    };
    if (picked()) return { collected: true };
    let dropPos = refreshPos();
    try {
      await this.lookAtPoint(bot, { x: dropPos.x, y: dropPos.y + 0.15, z: dropPos.z }, ctx);
    } catch (error) {
      if (error instanceof Interrupt) throw error;
    }
    if (await waitForPickup(150)) return { collected: true };
    const movements = this.configureMovements(bot, true);
    pf.setMovements(movements);
    pf.thinkTimeout = 4000;
    pf.tickTimeout = 40;
    pf.searchRadius = 32;
    let lastReason = 'no_path';
    let lastDetail: string | null = null;
    for (const range of [1.3, 1.7]) {
      throwIfInterrupted(ctx);
      if (picked()) return { collected: true };
      dropPos = refreshPos();
      const timeoutMs = Math.min(5000, Math.max(2500, Math.round(distance(bot.entity.position, dropPos) * 1000 + 1500)));
      // GoalNear lets the pathfinder pick any walkable standing spot within
      // range of the drop, so it walks around obstacles instead of trying to
      // enter the drop's own block cell.
      const goal = new goals.GoalNear(Math.floor(dropPos.x), Math.floor(dropPos.y), Math.floor(dropPos.z), range);
      this.stopPathfinder(bot);
      const travel = await this.travelToGoal(bot, goal, timeoutMs, ctx);
      if (travel.ok) {
        try {
          bot.clearControlStates();
        } catch {
          // no-op
        }
        if (await waitForPickup(1200)) return { collected: true };
        // Nudge toward the live drop: a short walk closes the last fraction
        // of a block when the path ended just outside pickup range.
        const entity = liveEntity();
        if (entity) {
          try {
            await this.lookAtPoint(bot, { x: entity.position.x, y: entity.position.y + 0.15, z: entity.position.z }, ctx);
            bot.setControlState('forward', true);
            try {
              if (await waitForPickup(400)) return { collected: true };
            } finally {
              bot.setControlState('forward', false);
            }
          } catch (error) {
            try {
              bot.setControlState('forward', false);
            } catch {
              // no-op
            }
            if (error instanceof Interrupt) throw error;
          }
        }
        if (await waitForPickup(700)) return { collected: true };
        lastReason = 'not_picked_up';
        lastDetail = `Stopped ${round1(distance(bot.entity.position, refreshPos()))} blocks from the drop.`;
        continue;
      }
      lastReason = /timeout|timed out/i.test(travel.detail ?? '') ? 'pickup_timeout' : 'no_path';
      lastDetail = travel.detail;
    }
    try {
      bot.clearControlStates();
    } catch {
      // no-op
    }
    return { collected: false, reason: lastReason, ...(lastDetail ? { detail: lastDetail } : {}) };
  }

  async eat(args: Args, ctx?: JobContext | null): Promise<ActionResult> {
    throwIfInterrupted(ctx);
    const bot = this.bot();
    if (!bot) return this.notConnected();
    const before = this.snapshot();
    if (!before) return this.notConnected();
    if (before.raw.food >= 20) return this.failure(before, 'not_hungry', { food: before.raw.food });
    const wanted = asString(args.item);
    if (wanted && !this.mcData.foodsByName[wanted]) return this.failure(before, 'not_food', { item: wanted });
    const invItems = bot.inventory.items() as BotItem[];
    const foods = invItems
      .filter((item) => Boolean(this.mcData.foodsByName[item.name]) && (!wanted || item.name === wanted))
      .sort((a, b) => (this.mcData.foodsByName[b.name]?.effectiveQuality ?? 0) - (this.mcData.foodsByName[a.name]?.effectiveQuality ?? 0));
    const food = foods[0];
    if (!food) return this.failure(before, wanted ? 'item_not_in_inventory' : 'no_food', wanted ? { item: wanted } : {});
    try {
      await raceAbort(bot.equip(food, 'hand'), ctx);
      await this.humanizer.pause('action', ctx);
      await raceAbort(withTimeout(bot.consume(), 7000, 'consume_timeout'), ctx);
      await this.humanizer.pause('action', ctx);
      const after = this.snapshot();
      if (!after || after.raw.food <= before.raw.food) {
        return this.failure(before, 'eat_failed', { food: food.name });
      }
      return this.finish(before, true, null, { ate: food.name });
    } catch (error) {
      if (error instanceof Interrupt) throw error;
      const msg = errorMessage(error);
      if (/food is full/i.test(msg)) return this.failure(before, 'not_hungry');
      if (/timeout|timed out/i.test(msg)) return this.failure(before, 'consume_timeout', { food: food.name });
      return this.failure(before, 'eat_failed', { detail: msg, food: food.name });
    }
  }

  private chooseBestTool(bot: Bot, blockName: string | null, purpose: string): { item: BotItem | null; reason: string | null } {
    const invItems = (bot.inventory.items() as BotItem[]).filter((item) => toolKind(item.name) !== null || item.name === 'shears');
    if (invItems.length === 0) return { item: null, reason: 'no_suitable_tool' };
    if (purpose === 'weapon') {
      const swords = invItems.filter((i) => toolKind(i.name) === 'sword').sort((a, b) => materialRank(b.name) - materialRank(a.name));
      const axes = invItems.filter((i) => toolKind(i.name) === 'axe').sort((a, b) => materialRank(b.name) - materialRank(a.name));
      const best = swords[0] ?? axes[0] ?? null;
      return best ? { item: best, reason: null } : { item: null, reason: 'no_suitable_tool' };
    }
    if (!blockName) return { item: null, reason: 'missing_block' };
    const blockData = this.mcData.blocksByName[blockName];
    if (!blockData) return { item: null, reason: 'unknown_block' };
    const harvestIds = blockData.harvestTools ? new Set(Object.keys(blockData.harvestTools)) : null;
    if (harvestIds && harvestIds.size > 0) {
      const eligible = invItems
        .filter((item) => harvestIds.has(String(item.type)))
        .sort((a, b) => materialRank(b.name) - materialRank(a.name) || toolKind(b.name)!.localeCompare(toolKind(a.name)!));
      return eligible[0] ? { item: eligible[0], reason: null } : { item: null, reason: 'no_suitable_tool' };
    }
    const wantedKind = preferredToolKind(blockName);
    if (!wantedKind) return { item: null, reason: 'no_suitable_tool' };
    const candidates = invItems
      .filter((item) => toolKind(item.name) === wantedKind)
      .sort((a, b) => materialRank(b.name) - materialRank(a.name));
    return candidates[0] ? { item: candidates[0], reason: null } : { item: null, reason: 'no_suitable_tool' };
  }

  async equipBestTool(args: Args, ctx?: JobContext | null): Promise<ActionResult> {
    throwIfInterrupted(ctx);
    const bot = this.bot();
    if (!bot) return this.notConnected();
    const before = this.snapshot();
    const blockName = asString(args.block);
    const purpose = asString(args.purpose) ?? 'dig';
    if (purpose !== 'dig' && purpose !== 'weapon') return this.failure(before, 'invalid_purpose', { allowed: ['dig', 'weapon'] });
    if (purpose === 'dig' && !blockName) return this.failure(before, 'missing_arguments', { needed: ['block'] });
    const choice = this.chooseBestTool(bot, blockName, purpose);
    if (!choice.item) {
      return this.failure(before, choice.reason ?? 'no_suitable_tool', {
        ...(blockName ? { block: blockName } : {}),
        note: purpose === 'weapon'
          ? 'No sword or axe is in the inventory.'
          : 'No suitable tool is in the inventory. Digging by hand may still work, but some blocks drop nothing without the right tool.',
      });
    }
    const held = bot.heldItem as BotItem | null;
    if (held && held.name === choice.item.name) {
      return this.finish(before, true, null, { equipped: choice.item.name, already_held: true });
    }
    try {
      await this.humanizer.pause('action', ctx);
      await raceAbort(bot.equip(choice.item, 'hand'), ctx);
      await this.humanizer.pause('action', ctx);
      return this.finish(before, true, null, { equipped: choice.item.name, already_held: false });
    } catch (error) {
      if (error instanceof Interrupt) throw error;
      return this.failure(before, 'equip_failed', { detail: errorMessage(error), tool: choice.item.name });
    }
  }

  async craft(args: Args, ctx?: JobContext | null): Promise<ActionResult> {
    throwIfInterrupted(ctx);
    const bot = this.bot();
    if (!bot) return this.notConnected();
    const before = this.snapshot();
    const itemName = asString(args.item);
    if (!itemName) return this.failure(before, 'missing_arguments', { needed: ['item'] });
    const itemData = this.mcData.itemsByName[itemName];
    if (!itemData) return this.failure(before, 'unknown_item', { item: itemName });
    const count = asNumber(args.count) ?? 1;
    if (!Number.isInteger(count) || count < 1 || count > 256) return this.failure(before, 'invalid_count', { min: 1, max: 256 });
    let tableUsed = false;
    let tableBlock: BotBlock | null = null;
    let tableLooked = false;
    let leftInGrid: Record<string, number> = {};
    let craftsDone = 0;
    try {
      if (bot.currentWindow) {
        // A leftover container window blocks inventory and table clicks.
        try {
          bot.closeWindow(bot.currentWindow);
        } catch {
          // no-op
        }
        await delay(100, ctx);
      }
      const findTable = async (): Promise<BotBlock | 'walk_failed' | 'not_found'> => {
        const isTable = (name: string): boolean => name === 'crafting_table';
        let table = this.findReachableBlock(bot, isTable);
        if (table) return table;
        const target = this.nearestObservedBlock(bot, isTable);
        if (!target) return 'not_found';
        const walk = await this.goto({ target: target.handle, range: 2 }, ctx);
        if (!walk.ok) return 'walk_failed';
        table = this.findReachableBlock(bot, isTable);
        return table ?? 'not_found';
      };
      let recipes = bot.recipesFor(itemData.id, null, 1, null) as CraftRecipe[];
      if (recipes.length === 0) {
        const allRecipes = bot.recipesAll(itemData.id, null, true) as CraftRecipe[];
        if (allRecipes.length === 0) return this.failure(before, 'no_recipe', { item: itemName });
        const needsTable = allRecipes.some((recipe) => recipe.requiresTable === true);
        const hasReachableTable = Boolean(this.findReachableBlock(bot, (name) => name === 'crafting_table'));
        if (needsTable || hasReachableTable) {
          const found = await findTable();
          if (found === 'walk_failed') {
            return this.failure(before, 'crafting_table_not_found', {
              item: itemName,
              note: 'Could not walk to the observed crafting table.',
            });
          }
          if (found === 'not_found') {
            if (needsTable) {
              return this.failure(before, 'crafting_table_not_found', {
                item: itemName,
                note: 'No crafting table is in reach or in the observed map. Look around for one, or place one nearby.',
              });
            }
          } else {
            tableBlock = found;
            tableUsed = true;
            recipes = bot.recipesFor(itemData.id, null, 1, tableBlock) as CraftRecipe[];
          }
        }
        if (recipes.length === 0) {
          const reference = allRecipes[0];
          const inv = this.inventoryCounts(bot);
          const missing = (reference?.delta ?? [])
            .filter((delta) => delta.count < 0)
            .map((delta) => {
              const name = this.mcData.items[delta.id]?.name ?? String(delta.id);
              return { item: name, needed: -delta.count, have: inv[name] ?? 0 };
            });
          return this.failure(before, 'missing_ingredients', {
            item: itemName,
            ...(tableUsed ? { table_used: true } : {}),
            ...(missing.length > 0 ? { missing } : {}),
          });
        }
      }
      const recipe = recipes[0];
      const resultPerCraft = Math.max(1, Number(recipe.result?.count ?? 1));
      const wantedCrafts = Math.ceil(count / resultPerCraft);
      // Clamp the number of crafts to the materials actually in the inventory.
      const invStart = this.inventoryCounts(bot);
      let maxCrafts = wantedCrafts;
      for (const delta of recipe.delta ?? []) {
        if (delta.count >= 0) continue;
        const name = this.mcData.items[delta.id]?.name;
        if (!name) continue;
        maxCrafts = Math.min(maxCrafts, Math.floor((invStart[name] ?? 0) / (-delta.count)));
      }
      if (maxCrafts <= 0) {
        const missing = (recipe.delta ?? [])
          .filter((delta) => delta.count < 0)
          .map((delta) => {
            const name = this.mcData.items[delta.id]?.name ?? String(delta.id);
            return { item: name, needed: -delta.count, have: invStart[name] ?? 0 };
          });
        return this.failure(before, 'missing_ingredients', {
          item: itemName,
          ...(tableUsed ? { table_used: true } : {}),
          ...(missing.length > 0 ? { missing } : {}),
        });
      }
      const craftsPlanned = maxCrafts;
      const gridSize = tableBlock ? 3 : 2;
      if (tableBlock && !tableLooked) {
        try {
          await this.lookAtPoint(bot, this.blockCenter(tableBlock.position as Vec3Like), ctx);
        } catch (error) {
          if (error instanceof Interrupt) throw error;
        }
        tableLooked = true;
      }
      const totals = (extraInv: Record<string, number>): { crafted: number; consumed: Record<string, number> } => ({
        crafted: Math.max(0, (extraInv[itemName] ?? 0) - (before?.inventory[itemName] ?? 0)),
        consumed: this.inventoryNegativeDelta(before?.inventory ?? {}, extraInv),
      });
      const failWith = (reason: string, extra: Record<string, unknown> = {}): ActionResult => {
        const { crafted, consumed } = totals(this.inventoryCounts(bot));
        return this.failure(before, reason, {
          item: itemName,
          requested: count,
          crafts_done: craftsDone,
          crafts_planned: craftsPlanned,
          expected_output: craftsPlanned * resultPerCraft,
          crafted,
          consumed,
          left_in_grid: leftInGrid,
          table_used: tableUsed,
          ...extra,
        });
      };
      for (let i = 0; i < craftsPlanned; i += 1) {
        throwIfInterrupted(ctx);
        await this.humanizer.pause('container', ctx);
        const stepInvBefore = this.inventoryCounts(bot);
        let tableWindow: BotWindow | null = null;
        try {
          let window: BotWindow = bot.inventory;
          if (tableBlock) {
            tableWindow = await openCraftingTable(bot, tableBlock, ctx);
            if (!tableWindow) return failWith('craft_table_open_failed');
            window = tableWindow;
          }
          await syncBotWindow(bot, window, ctx);
          const step = await craftOnceInWindow(bot, recipe, window, gridSize, gridSize, ctx);
          if (tableWindow) {
            if (!step.ok) await clearCraftingGrid(bot, tableWindow, 9, ctx);
            await closeBotWindow(bot, tableWindow, ctx);
            tableWindow = null;
          }
          if (!step.ok) {
            leftInGrid = await recoverCraftingWindow(bot, ctx);
            // The server may have finished the craft even if a click timed out.
            await delay(120, ctx);
            await syncBotWindow(bot, bot.inventory, ctx);
            const stepInvAfter = this.inventoryCounts(bot);
            const gainedNow = Math.max(0, (stepInvAfter[itemName] ?? 0) - (stepInvBefore[itemName] ?? 0));
            if (gainedNow > 0) {
              craftsDone += 1;
              continue;
            }
            leftInGrid = await recoverCraftingWindow(bot, ctx);
            return failWith(step.reason ?? 'craft_failed', step.detail ? { detail: step.detail } : {});
          }
          await syncBotWindow(bot, bot.inventory, ctx);
          await delay(60, ctx);
          const stepInvAfter = this.inventoryCounts(bot);
          const gained = Math.max(0, (stepInvAfter[itemName] ?? 0) - (stepInvBefore[itemName] ?? 0));
          if (gained <= 0) {
            leftInGrid = await recoverCraftingWindow(bot, ctx);
            return failWith(step.uncertain ? 'craft_timeout' : 'craft_not_consumed');
          }
          craftsDone += 1;
        } catch (error) {
          if (tableWindow) await closeBotWindow(bot, tableWindow, ctx);
          leftInGrid = await recoverCraftingWindow(bot, ctx);
          await syncBotWindow(bot, bot.inventory, ctx);
          if (error instanceof Interrupt) throw error;
          const msg = errorMessage(error);
          if (/missing ingredient/i.test(msg)) return failWith('missing_ingredients', { detail: msg });
          return failWith(/timeout|timed out/i.test(msg) ? 'craft_timeout' : 'craft_failed', { detail: msg });
        }
      }
      const { crafted, consumed } = totals(this.inventoryCounts(bot));
      leftInGrid = await recoverCraftingWindow(bot, ctx);
      const extra = {
        item: itemName,
        requested: count,
        crafted,
        crafts: craftsDone,
        crafts_planned: craftsPlanned,
        expected_output: craftsPlanned * resultPerCraft,
        consumed,
        left_in_grid: leftInGrid,
        table_used: tableUsed,
        ...(craftsPlanned < wantedCrafts ? { clamped_to_materials: true } : {}),
      };
      if (craftsPlanned < wantedCrafts) {
        return this.failure(before, 'missing_ingredients', {
          ...extra,
          note: `Only enough materials for ${craftsDone} craft(s) (${craftsDone * resultPerCraft} ${itemName}). Check inventory() and gather more materials.`,
        });
      }
      if (crafted < count || craftsDone < wantedCrafts) {
        return this.failure(before, 'craft_incomplete', {
          ...extra,
          note: 'The craft finished with less output than expected. Check inventory() and the crafting grid.',
        });
      }
      return this.finish(before, true, null, extra);
    } catch (error) {
      if (error instanceof Interrupt) throw error;
      try {
        leftInGrid = await recoverCraftingWindow(bot, ctx);
      } catch (cleanupError) {
        if (cleanupError instanceof Interrupt) throw cleanupError;
      }
      const afterInv = this.inventoryCounts(bot);
      const crafted = Math.max(0, (afterInv[itemName] ?? 0) - (before?.inventory[itemName] ?? 0));
      const consumed = this.inventoryNegativeDelta(before?.inventory ?? {}, afterInv);
      const msg = errorMessage(error);
      return this.failure(before, /missing ingredient/i.test(msg) ? 'missing_ingredients' : /timeout|timed out/i.test(msg) ? 'craft_timeout' : 'craft_failed', {
        detail: msg,
        item: itemName,
        requested: count,
        crafted,
        consumed,
        left_in_grid: leftInGrid,
        table_used: tableUsed,
      });
    }
  }

  /**
   * Build straight up by jumping and placing a block under the bot's feet.
   * Useful for blocks above reach or for climbing out of a hole.
   */
  async pillarUp(args: Args, ctx?: JobContext | null): Promise<ActionResult> {
    throwIfInterrupted(ctx);
    const bot = this.bot();
    if (!bot) return this.notConnected();
    const before = this.snapshot();
    const requested = asNumber(args.blocks) ?? 1;
    if (!Number.isInteger(requested) || requested < 1 || requested > 8) return this.failure(before, 'invalid_count', { min: 1, max: 8 });
    const preferred = asString(args.item);
    const unusable = new Set([
      'sand', 'red_sand', 'suspicious_sand', 'gravel', 'suspicious_gravel', 'concrete_powder',
      'anvil', 'chipped_anvil', 'damaged_anvil', 'chest', 'trapped_chest', 'ender_chest',
      'crafting_table', 'furnace', 'blast_furnace', 'smoker', 'barrel', 'hopper', 'dispenser', 'dropper',
    ]);
    const blockedSuffixes = ['_bed', '_door', '_trapdoor', '_slab', '_stairs', '_fence', '_fence_gate', '_wall', '_sign', '_hanging_sign', '_torch', '_banner', '_button', '_pressure_plate', '_carpet', '_sapling', '_shulker_box'];
    const pickBlock = (): BotItem | null => {
      const items = (bot.inventory.items() as BotItem[]).filter((item) => {
        if (unusable.has(item.name) || blockedSuffixes.some((suffix) => item.name.endsWith(suffix))) return false;
        const data = this.mcData.blocksByName[item.name];
        return Boolean(data && data.boundingBox === 'block');
      });
      if (preferred) return items.find((item) => item.name === preferred) ?? null;
      const priority = ['dirt', 'cobblestone', 'cobbled_deepslate', 'stone', 'netherrack', 'dirt_path', 'coarse_dirt', 'rooted_dirt'];
      for (const name of priority) {
        const found = items.find((item) => item.name === name);
        if (found) return found;
      }
      const planks = items.find((item) => item.name.endsWith('_planks') || item.name.endsWith('_log') || item.name.endsWith('_stem'));
      return planks ?? items[0] ?? null;
    };
    let placed = 0;
    let usedItem: string | null = null;
    try {
      for (let step = 0; step < requested; step += 1) {
        throwIfInterrupted(ctx);
        const item = pickBlock();
        if (!item) {
          if (placed === 0) {
            return this.failure(before, preferred ? 'item_not_in_inventory' : 'no_pillar_block', {
              ...(preferred ? { item: preferred } : {}),
              note: 'Need a full block such as dirt, cobblestone, or planks in the inventory.',
            });
          }
          break;
        }
        if (bot.heldItem?.name !== item.name) {
          await this.humanizer.pause('action', ctx);
          await raceAbort(bot.equip(item, 'hand'), ctx);
        }
        const feet = bot.entity.position;
        const fx = Math.floor(feet.x);
        const fy = Math.floor(feet.y);
        const fz = Math.floor(feet.z);
        const head1 = bot.blockAt(new Vec3(fx, fy + 1, fz));
        const head2 = bot.blockAt(new Vec3(fx, fy + 2, fz));
        const solidAt = (block: BotBlock | null): boolean => {
          if (!block) return false;
          const data = this.mcData.blocksByName[block.name];
          return data ? data.boundingBox === 'block' : Boolean(block.boundingBox === 'block');
        };
        if (solidAt(head1) || solidAt(head2)) {
          if (placed === 0) {
            return this.failure(before, 'pillar_blocked', {
              block: solidAt(head1) ? head1?.name ?? null : head2?.name ?? null,
              note: 'There is not enough free space above your head to build up.',
            });
          }
          break;
        }
        const reference = bot.blockAt(new Vec3(fx, fy - 1, fz));
        if (!reference || !solidAt(reference)) {
          if (placed === 0) return this.failure(before, 'pillar_place_failed', { note: 'No solid block under your feet to build from.' });
          break;
        }
        const startY = feet.y;
        const jumpDeadline = Date.now() + 1200;
        bot.setControlState('jump', true);
        let highEnough = false;
        while (Date.now() < jumpDeadline) {
          throwIfInterrupted(ctx);
          await delay(25, ctx);
          const p = bot.entity.position;
          if (!bot.entity.onGround && p.y >= startY + 1.05) {
            highEnough = true;
            break;
          }
        }
        if (!highEnough) {
          bot.setControlState('jump', false);
          if (placed === 0) return this.failure(before, 'pillar_jump_failed');
          break;
        }
        try {
          await raceAbort(withTimeout(bot.placeBlock(reference, new Vec3(0, 1, 0)), 3000, 'pillar_place_timeout'), ctx);
        } catch (error) {
          bot.setControlState('jump', false);
          if (error instanceof Interrupt) throw error;
          if (placed === 0) {
            return this.failure(before, 'pillar_place_failed', { detail: errorMessage(error) });
          }
          break;
        }
        bot.setControlState('jump', false);
        const landDeadline = Date.now() + 1500;
        while (Date.now() < landDeadline) {
          throwIfInterrupted(ctx);
          if (bot.entity.onGround) break;
          await delay(25, ctx);
        }
        bot.clearControlStates();
        const newFeet = bot.entity.position;
        const placedBlock = bot.blockAt(new Vec3(fx, fy, fz));
        if (placedBlock && solidAt(placedBlock) && Math.floor(newFeet.y) > fy) {
          placed += 1;
          usedItem = item.name;
          this.perception.markBlockObserved({ x: fx, y: fy, z: fz }, placedBlock.name);
        } else {
          if (placed === 0) return this.failure(before, 'pillar_place_failed');
          break;
        }
      }
      const here = bot.entity.position;
      return this.finish(before, true, null, {
        pillar_blocks: placed,
        requested,
        ...(usedItem ? { item: usedItem } : {}),
        ...this.withPosition({}, { x: here.x, y: here.y, z: here.z }),
      });
    } catch (error) {
      try {
        bot.setControlState('jump', false);
        bot.clearControlStates();
      } catch {
        // no-op
      }
      if (error instanceof Interrupt) throw error;
      return this.failure(before, 'pillar_failed', { detail: errorMessage(error), pillar_blocks: placed });
    }
  }

  private async recoverFurnaceLeftovers(
    furnace: Awaited<ReturnType<Bot['openFurnace']>>,
    ctx?: JobContext | null,
  ): Promise<Record<string, number>> {
    const recovered: Record<string, number> = {};
    const add = (item: { name?: string; count?: number } | null | undefined): void => {
      if (item?.name && item.count) recovered[item.name] = (recovered[item.name] ?? 0) + item.count;
    };
    try {
      for (let i = 0; i < 6; i += 1) {
        const out = furnace.outputItem() as BotItem | null;
        if (!out || !out.name) break;
        await raceAbort(withTimeout(Promise.resolve(furnace.takeOutput()), 5000, 'furnace_take_timeout'), ctx);
        add(out);
      }
    } catch (error) {
      if (error instanceof Interrupt) throw error;
    }
    for (const kind of ['input', 'fuel'] as const) {
      try {
        for (let i = 0; i < 6; i += 1) {
          const item = (kind === 'input' ? furnace.inputItem() : furnace.fuelItem()) as BotItem | null;
          if (!item || !item.name) break;
          const take = kind === 'input' ? furnace.takeInput() : furnace.takeFuel();
          await raceAbort(withTimeout(Promise.resolve(take), 5000, 'furnace_take_timeout'), ctx);
          add(item);
        }
      } catch (error) {
        if (error instanceof Interrupt) throw error;
      }
    }
    return recovered;
  }

  private resolveSmeltRecipe(itemName: string): { input: string; output: string } | null {
    if (SMELT_RECIPES[itemName]) return { input: itemName, output: SMELT_RECIPES[itemName] };
    for (const [input, output] of Object.entries(SMELT_RECIPES)) {
      if (output === itemName) return { input, output };
    }
    return null;
  }

  async smelt(args: Args, ctx?: JobContext | null): Promise<ActionResult> {
    throwIfInterrupted(ctx);
    const bot = this.bot();
    if (!bot) return this.notConnected();
    const before = this.snapshot();
    const itemName = asString(args.item);
    if (!itemName) return this.failure(before, 'missing_arguments', { needed: ['item'] });
    const recipe = this.resolveSmeltRecipe(itemName);
    if (!recipe) return this.failure(before, 'no_smelt_recipe', { item: itemName });
    const inputData = this.mcData.itemsByName[recipe.input];
    const outputData = this.mcData.itemsByName[recipe.output];
    if (!inputData || !outputData) return this.failure(before, 'no_smelt_recipe', { item: itemName });
    const count = asNumber(args.count) ?? 1;
    if (!Number.isInteger(count) || count < 1 || count > 64) return this.failure(before, 'invalid_count', { min: 1, max: 64 });
    const inv = this.inventoryCounts(bot);
    if ((inv[recipe.input] ?? 0) < count) return this.failure(before, 'missing_ingredients', { item: recipe.input, needed: count, have: inv[recipe.input] ?? 0 });
    const requestedFuel = asString(args.fuel);
    let fuelName: string | null = null;
    if (requestedFuel) {
      if (!(requestedFuel in FUEL_UNITS)) return this.failure(before, 'not_a_fuel', { item: requestedFuel });
      if ((inv[requestedFuel] ?? 0) <= 0) return this.failure(before, 'missing_fuel', { item: requestedFuel });
      fuelName = requestedFuel;
    } else {
      for (const candidate of FUEL_PRIORITY) {
        if ((inv[candidate] ?? 0) > 0) {
          fuelName = candidate;
          break;
        }
      }
      if (!fuelName) {
        for (const [name, units] of Object.entries(FUEL_UNITS)) {
          if (units > 1 && (inv[name] ?? 0) > 0) {
            fuelName = name;
            break;
          }
        }
      }
    }
    if (!fuelName) return this.failure(before, 'missing_fuel');
    const fuelData = this.mcData.itemsByName[fuelName];
    if (!fuelData) return this.failure(before, 'missing_fuel', { item: fuelName });
    const fuelCount = Math.max(1, Math.ceil(count / (FUEL_UNITS[fuelName] ?? 1)));
    if ((inv[fuelName] ?? 0) < fuelCount) return this.failure(before, 'missing_fuel', { item: fuelName, needed: fuelCount, have: inv[fuelName] ?? 0 });

    const isFurnace = (name: string): boolean => name === 'furnace' || name === 'blast_furnace' || name === 'smoker';
    let furnaceBlock = this.findReachableBlock(bot, isFurnace);
    if (!furnaceBlock) {
      const target = this.nearestObservedBlock(bot, isFurnace);
      if (target) {
        // Walk to the observed furnace when it is out of reach.
        const walk = await this.goto({ target: target.handle, range: 2 }, ctx);
        if (!walk.ok) {
          return this.failure(before, String(walk.reason ?? 'goto_failed'), {
            target: target.handle,
            ...(walk.detail ? { detail: walk.detail } : {}),
            note: 'Could not walk to the observed furnace.',
          });
        }
        furnaceBlock = this.findReachableBlock(bot, isFurnace);
      }
    }
    if (!furnaceBlock) return this.failure(before, 'furnace_not_found', { note: 'No furnace is within reach with clear line of sight. Look around for one, then retry.' });
    let furnace: Awaited<ReturnType<Bot['openFurnace']>> | null = null;
    try {
      await this.lookAtPoint(bot, this.blockCenter(furnaceBlock.position as Vec3Like), ctx);
      await this.humanizer.pause('container', ctx);
      furnace = await raceAbort(withTimeout(bot.openFurnace(furnaceBlock), 8000, 'furnace_timeout'), ctx);
      const inputExisting = furnace.inputItem();
      const fuelExisting = furnace.fuelItem();
      const outputExisting = furnace.outputItem();
      if (inputExisting || fuelExisting || outputExisting) {
        await this.memory.setContainer({
          dimension: this.perception.dimension(),
          position: furnaceBlock.position as Vec3Like,
          items: this.containerContents(furnace),
        });
        return this.failure(before, 'furnace_not_empty', { note: 'Collect the furnace contents before smelting.' });
      }
      await raceAbort(furnace.putFuel(fuelData.id, null, fuelCount), ctx);
      await raceAbort(furnace.putInput(inputData.id, null, count), ctx);
      const timeoutMs = Math.max(8000, count * 10000 + 4000);
      const deadline = Date.now() + timeoutMs;
      let collected = 0;
      while (collected < count && Date.now() < deadline) {
        throwIfInterrupted(ctx);
        const out = furnace.outputItem() as BotItem | null;
        if (out && out.count > 0) {
          const taken = await raceAbort(furnace.takeOutput(), ctx);
          collected += (taken as BotItem | undefined)?.count ?? out.count;
          await delay(150, ctx);
          continue;
        }
        if (bot.currentWindow !== furnace) break;
        await delay(250, ctx);
      }
      const ok = collected >= count;
      const baseExtra: Record<string, unknown> = {
        input: recipe.input,
        output: recipe.output,
        requested: count,
        collected,
        fuel: fuelName,
        fuel_used: fuelCount,
      };
      if (!ok) {
        if (bot.currentWindow !== furnace) return this.failure(before, 'furnace_closed', { ...baseExtra, note: 'Furnace window closed before smelting finished.' });
        // Recover any partial output and leftover input/fuel before closing.
        const recovered = await this.recoverFurnaceLeftovers(furnace, ctx);
        const extra = Object.keys(recovered).length > 0 ? { ...baseExtra, leftovers_recovered: recovered } : baseExtra;
        if (Date.now() >= deadline) {
          return this.failure(before, 'smelt_timeout', { ...extra, detail: 'Timed out waiting for furnace output.' });
        }
        return this.failure(before, 'smelt_incomplete', extra);
      }
      const recovered = await this.recoverFurnaceLeftovers(furnace, ctx);
      const extra = Object.keys(recovered).length > 0 ? { ...baseExtra, leftovers_recovered: recovered } : baseExtra;
      return this.finish(before, true, null, extra);
    } catch (error) {
      if (error instanceof Interrupt) throw error;
      const msg = errorMessage(error);
      return this.failure(before, /timeout|timed out/i.test(msg) ? 'furnace_timeout' : 'smelt_failed', { detail: msg, input: recipe.input, output: recipe.output });
    } finally {
      try {
        if (furnace && bot.currentWindow === furnace) bot.closeWindow(furnace);
      } catch {
        // no-op
      }
    }
  }

  async sleep(args: Args, ctx?: JobContext | null): Promise<ActionResult> {
    throwIfInterrupted(ctx);
    const bot = this.bot();
    if (!bot) return this.notConnected();
    const before = this.snapshot();
    if (!before) return this.notConnected();
    if (bot.isSleeping) return this.failure(before, 'already_sleeping');
    const rawTime = before.raw.timeTicks % 24000;
    const isNight = rawTime >= 12541 && rawTime <= 23458;
    if (!isNight && before.raw.weather !== 'thunder') {
      return this.failure(before, 'not_night', { time_period: this.perception.status().time });
    }
    let bedPos: Vec3Like | null = null;
    let bedBlock: BotBlock | null = null;
    if (args.target !== undefined && args.target !== null) {
      const resolved = this.resolveBlockTarget(args.target);
      if (!resolved.ok) return this.failure(before, resolved.reason);
      const block = bot.blockAt(new Vec3(resolved.pos.x, resolved.pos.y, resolved.pos.z));
      if (!block || !block.name.endsWith('_bed')) return this.failure(before, 'not_a_bed', { block: block?.name ?? null });
      const dist = distance(this.eyePosition(bot), this.blockCenter(resolved.pos));
      if (dist > this.config.limits.max_reach + 0.01) return this.failure(before, 'out_of_reach', { distance: round1(dist), max: this.config.limits.max_reach });
      if (!this.perception.hasLineOfSightToBlock(resolved.pos)) {
        return this.failure(before, 'not_visible', { note: 'Line of sight to the bed is blocked.' });
      }
      bedPos = resolved.pos;
      bedBlock = block;
    } else {
      const beds = this.perception.observed.findBlocks(this.perception.dimension(), bot.entity.position, 8, (name) => name.endsWith('_bed'), 16);
      const eye = this.eyePosition(bot);
      for (const bed of beds) {
        const dist = distance(eye, this.blockCenter(bed));
        if (dist > this.config.limits.max_reach + 0.01) continue;
        if (!this.perception.hasLineOfSightToBlock(bed)) continue;
        const block = bot.blockAt(new Vec3(bed.x, bed.y, bed.z));
        if (block) {
          bedPos = { x: bed.x, y: bed.y, z: bed.z };
          bedBlock = block;
          break;
        }
      }
      if (!bedPos || !bedBlock) return this.failure(before, 'bed_not_found', { note: 'A bed must be within reach and in line of sight.' });
    }
    try {
      await this.lookAtPoint(bot, this.blockCenter(bedPos), ctx);
      await this.humanizer.pause('action', ctx);
      await raceAbort(withTimeout(bot.sleep(bedBlock), 6000, 'sleep_timeout'), ctx);
      return this.finish(before, true, null, { sleeping: true, bed: bedBlock.name, ...this.withPosition({}, bedPos) });
    } catch (error) {
      if (error instanceof Interrupt) throw error;
      const msg = errorMessage(error);
      if (/not.*night|day/i.test(msg)) return this.failure(before, 'not_night');
      if (/monster|nearby|player/i.test(msg)) return this.failure(before, 'bed_unsafe', { detail: msg });
      if (/occupied|obstructed/i.test(msg)) return this.failure(before, 'bed_obstructed', { detail: msg });
      if (/timeout|timed out/i.test(msg)) return this.failure(before, 'sleep_timeout');
      return this.failure(before, 'sleep_failed', { detail: msg });
    }
  }

  // ---------- Memory methods exposed to skills ----------

  private async memoryGetWaypoint(args: Args): Promise<Record<string, unknown>> {
    const name = asString(args.name);
    if (!name) return { ok: false, reason: 'missing_arguments' };
    const wp = await this.memory.getWaypoint(name.toLowerCase());
    if (!wp) return { ok: false, reason: 'waypoint_not_found', name };
    const pose = this.perception.pose();
    const bot = this.bot();
    const rel = pose && bot ? relativeTo(bot.entity.position, pose.yaw, wp.position) : null;
    return {
      ok: true,
      waypoint: {
        name: wp.name,
        note: wp.note,
        ...(this.config.perception.mode !== 'strict' ? { position: wp.position } : {}),
        ...(rel ? { relative: { distance: rel.distance, direction: rel.direction, up: rel.up } } : {}),
      },
    };
  }

  private async memorySetWaypoint(args: Args): Promise<Record<string, unknown>> {
    const name = asString(args.name);
    if (!name) return { ok: false, reason: 'missing_arguments' };
    const bot = this.bot();
    if (!bot) return this.notConnected();
    const wp = await this.memory.setWaypoint(name, bot.entity.position, asString(args.note) ?? '');
    return {
      ok: true,
      waypoint: {
        name: wp.name,
        note: wp.note,
        ...(this.config.perception.mode !== 'strict' ? { position: wp.position } : {}),
      },
    };
  }

  private async memoryListContainers(): Promise<Record<string, unknown>> {
    const containers = await this.memory.listContainers();
    const pose = this.perception.pose();
    const bot = this.bot();
    return {
      ok: true,
      containers: containers.map((c) => ({
        key: c.key,
        dimension: c.dimension,
        items: c.items,
        note: c.note,
        updated_at: c.updated_at,
        ...(this.config.perception.mode !== 'strict' ? { position: c.position } : {}),
        ...(pose && bot && c.dimension === this.perception.dimension()
          ? { relative: relativeTo(bot.entity.position, pose.yaw, c.position) }
          : {}),
      })),
    };
  }

  private async memoryListNotes(args: Args): Promise<Record<string, unknown>> {
    const scope = args.scope === 'universal' ? 'universal' : 'world';
    const query = asString(args.query) ?? undefined;
    return { ok: true, scope, notes: await this.memory.listNotes(scope, query) };
  }

  private async memoryAddNote(args: Args): Promise<Record<string, unknown>> {
    const scope = args.scope === 'universal' ? 'universal' : 'world';
    const text = asString(args.text);
    if (!text) return { ok: false, reason: 'missing_arguments' };
    const tags = Array.isArray(args.tags) ? args.tags.filter((t): t is string => typeof t === 'string') : [];
    return { ok: true, note: await this.memory.addNote(scope, text, tags) };
  }

  private async memoryListGoals(): Promise<Record<string, unknown>> {
    const goals = await this.memory.listGoals();
    return { ok: true, goals, top: goals.length > 0 ? goals[goals.length - 1] : null };
  }

  // ---------- Dispatch for sandbox RPC ----------

  /** Invoke a method from the skill API allowlist. Throws Interrupt when interrupted. */
  async invoke(method: ApiMethod | string, rawArgs: unknown, ctx?: JobContext | null): Promise<Record<string, unknown>> {
    throwIfInterrupted(ctx);
    const args = asRecord(rawArgs);
    if (LOCKED_METHODS.has(String(method))) {
      return this.withActionLock(() => this.dispatch(method, args, ctx), ctx);
    }
    return this.dispatch(method, args, ctx);
  }

  private async dispatch(method: ApiMethod | string, args: Args, ctx?: JobContext | null): Promise<Record<string, unknown>> {
    switch (method) {
      case 'move': return this.move(args, ctx);
      case 'look': return this.look(args, ctx);
      case 'dig': return this.dig(args, ctx);
      case 'place': return this.place(args, ctx);
      case 'useItem': return this.useItem(args, ctx);
      case 'attack': return this.attack(args, ctx);
      case 'selectHotbar': return this.selectHotbar(args, ctx);
      case 'chat': return this.chat(args, ctx);
      case 'openContainer': return this.openContainer(args, ctx);
      case 'windowClick': return this.windowClick(args, ctx);
      case 'closeContainer': return this.closeContainer(args, ctx);
      case 'takeFromContainer': return this.takeFromContainer(args, ctx);
      case 'putToContainer': return this.putToContainer(args, ctx);
      case 'wait': return this.wait(args, ctx);
      case 'goto': return this.goto(args, ctx);
      case 'collectDrops': return this.collectDrops(args, ctx);
      case 'eat': return this.eat(args, ctx);
      case 'equipBestTool': return this.equipBestTool(args, ctx);
      case 'craft': return this.craft(args, ctx);
      case 'pillarUp': return this.pillarUp(args, ctx);
      case 'smelt': return this.smelt(args, ctx);
      case 'sleep': return this.sleep(args, ctx);
      case 'status': return this.status();
      case 'lookAround': return this.lookAround(args, ctx);
      case 'scan': return this.scan(String(args.name ?? ''), asNumber(args.radius) ?? undefined, asNumber(args.limit) ?? undefined);
      case 'inspect': return this.inspect(args.target as string | Vec3Like, ctx);
      case 'recall': return this.recall(String(args.query ?? ''), asNumber(args.limit) ?? undefined);
      case 'inventory': return this.inventory();
      case 'memory.getWaypoint': return this.memoryGetWaypoint(args);
      case 'memory.setWaypoint': return this.memorySetWaypoint(args);
      case 'memory.listContainers': return this.memoryListContainers();
      case 'memory.listNotes': return this.memoryListNotes(args);
      case 'memory.addNote': return this.memoryAddNote(args);
      case 'memory.listGoals': return this.memoryListGoals();
      default:
        throw new Error(`Method not allowed: ${String(method)}`);
    }
  }
}
