import minecraftData from 'minecraft-data';
import type { IndexedData } from 'minecraft-data';
import type { Bot } from 'mineflayer';
import pathfinderPkg from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import type { AppConfig } from '../config.js';
import { logger } from '../logger.js';
import type { PerceptionService } from '../perception/service.js';
import type { RawStatus } from '../perception/profile.js';
import type { EventBus } from '../runtime/events.js';
import { delay, raceAbort, throwIfInterrupted, withTimeout, type JobContext } from '../runtime/context.js';
import { errorMessage, Interrupt } from '../util/errors.js';
import {
  distance,
  isFiniteVec,
  relativeTo,
  round1,
  roundVec,
  yawPitchTo,
  type Vec3Like,
} from '../util/geometry.js';
import type { ContainerItem, WorldMemory } from '../memory/worldMemory.js';
import type { ApiMethod } from '../runtime/apiSurface.js';
import { Humanizer } from './humanize.js';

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
    return {
      ok,
      reason: ok ? null : (reason ?? 'action_failed'),
      ...extra,
      state_delta: this.computeDelta(before, after, this.config.perception.mode),
    };
  }

  private notConnected(): ActionResult {
    return { ok: false, reason: 'not_connected', state_delta: {} };
  }

  private failure(before: Snapshot | null, reason: string, extra: Record<string, unknown> = {}): ActionResult {
    return this.finish(before, false, reason, extra);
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

  private nearestVisibleFurnace(bot: Bot, blockName: string): BotBlock | null {
    const feet = bot.entity.position;
    const eye = this.eyePosition(bot);
    const blocks = this.perception.observed.findBlocks(
      this.perception.dimension(),
      feet,
      Math.ceil(this.config.limits.max_reach) + 1,
      (name) => name === blockName,
      16,
    );
    let best: { block: BotBlock; dist: number } | null = null;
    for (const entry of blocks) {
      const center = this.blockCenter(entry);
      const dist = distance(eye, center);
      if (dist > this.config.limits.max_reach + 0.01) continue;
      if (!this.perception.isBlockVisibleNow(entry)) continue;
      const block = bot.blockAt(new Vec3(entry.x, entry.y, entry.z));
      if (block && (best === null || dist < best.dist)) {
        best = { block, dist };
      }
    }
    return best?.block ?? null;
  }

  // ---------- Perception-facing methods ----------

  status(): Record<string, unknown> {
    return this.perception.status();
  }

  lookAround(): Record<string, unknown> {
    return this.perception.lookAround();
  }

  scan(name: string, radius?: number): Record<string, unknown> {
    return this.perception.scan(name, radius);
  }

  inspect(target: string | Vec3Like): Record<string, unknown> {
    return this.perception.inspect(target);
  }

  recall(query: string): Promise<Record<string, unknown>> {
    return this.perception.recall(query);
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
      try {
        await delay(durationMs, ctx);
      } finally {
        for (const control of active) bot.setControlState(control, false);
      }
      await this.humanizer.pause('action', ctx);
      return this.finish(before, true, null);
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
    let yaw = bot.entity.yaw ?? 0;
    let pitch = bot.entity.pitch ?? 0;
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
    const eye = this.eyePosition(bot);
    const center = this.blockCenter(pos);
    const dist = distance(eye, center);
    if (dist > this.config.limits.max_reach + 0.01) return this.failure(before, 'out_of_reach', { distance: round1(dist), max: this.config.limits.max_reach });
    const visibleNow = this.perception.isBlockVisibleNow(pos);
    if (!visibleNow) return this.failure(before, 'not_visible');
    const block = bot.blockAt(new Vec3(pos.x, pos.y, pos.z));
    if (!block) return this.failure(before, 'block_not_loaded');
    const data = this.mcData.blocksByName[block.name];
    if (block.name === 'air' || block.name === 'cave_air' || block.name === 'void_air' || block.name === 'water' || block.name === 'lava') {
      return this.failure(before, 'cannot_dig', { block: block.name });
    }
    if (!(data?.diggable ?? block.diggable) || distance(eye, center) > this.config.limits.max_reach + 0.01) {
      return this.failure(before, 'not_diggable', { block: block.name });
    }
    const handle = this.perception.markBlockObserved(pos, block.name);
    try {
      await this.lookAtPoint(bot, center, ctx);
      await this.humanizer.pause('action', ctx);
      const digging = bot.dig(block, 'ignore');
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
      if (!afterBlock || afterBlock.name === 'air' || afterBlock.name === 'cave_air' || afterBlock.name === 'void_air') {
        this.perception.noteBlockRemoved(pos);
      } else {
        this.perception.markBlockObserved(pos, afterBlock.name);
      }
      return this.finish(before, true, null, { block: block.name, target: handle, ...this.withPosition({}, pos) });
    } catch (error) {
      if (error instanceof Interrupt) throw error;
      const msg = errorMessage(error);
      return this.failure(before, /timeout|timed out/i.test(msg) ? 'dig_timeout' : 'dig_failed', { detail: msg });
    }
  }

  async place(args: Args, ctx?: JobContext | null): Promise<ActionResult> {
    throwIfInterrupted(ctx);
    const bot = this.bot();
    if (!bot) return this.notConnected();
    const before = this.snapshot();
    const faceName = (asString(args.face) ?? 'top').toLowerCase();
    const faceVec = FACE_VECTORS[faceName];
    if (!faceVec) return this.failure(before, 'invalid_face', { allowed: Object.keys(FACE_VECTORS) });
    const resolved = this.resolveBlockTarget(args.target);
    if (!resolved.ok) return this.failure(before, resolved.reason);
    const refPos = resolved.pos;
    const eye = this.eyePosition(bot);
    const refCenter = this.blockCenter(refPos);
    const dist = distance(eye, refCenter);
    if (dist > this.config.limits.max_reach + 0.01) return this.failure(before, 'out_of_reach', { distance: round1(dist), max: this.config.limits.max_reach });
    if (!this.perception.isBlockVisibleNow(refPos)) return this.failure(before, 'not_visible');
    const refBlock = bot.blockAt(new Vec3(refPos.x, refPos.y, refPos.z));
    if (!refBlock || refBlock.name === 'air' || refBlock.name === 'water' || refBlock.name === 'lava') {
      return this.failure(before, 'invalid_support', { block: refBlock?.name ?? null });
    }
    const held = bot.heldItem as BotItem | null;
    if (!held) return this.failure(before, 'no_held_item');
    if (!this.mcData.blocksByName[held.name]) return this.failure(before, 'held_item_not_placeable', { held_item: held.name });
    const dest = { x: refPos.x + faceVec.x, y: refPos.y + faceVec.y, z: refPos.z + faceVec.z };
    const existing = bot.blockAt(new Vec3(dest.x, dest.y, dest.z));
    const replaceable = !existing || ['air', 'cave_air', 'void_air', 'water', 'short_grass', 'grass', 'fern', 'dead_bush', 'snow', 'vine'].includes(existing.name);
    if (!replaceable) return this.failure(before, 'place_occupied', { block: existing?.name ?? 'unknown' });
    try {
      const lookPoint = { x: refCenter.x + faceVec.x * 0.5, y: refCenter.y + faceVec.y * 0.5, z: refCenter.z + faceVec.z * 0.5 };
      await this.lookAtPoint(bot, lookPoint, ctx);
      await this.humanizer.pause('action', ctx);
      await raceAbort(withTimeout(bot.placeBlock(refBlock, new Vec3(faceVec.x, faceVec.y, faceVec.z)), 8000, 'place_timeout'), ctx);
      await this.humanizer.pause('action', ctx);
      const placed = bot.blockAt(new Vec3(dest.x, dest.y, dest.z));
      this.perception.markBlockObserved(dest, placed?.name ?? held.name);
      return this.finish(before, true, null, { placed: held.name, ...this.withPosition({}, dest) });
    } catch (error) {
      if (error instanceof Interrupt) throw error;
      const msg = errorMessage(error);
      return this.failure(before, /timeout|timed out/i.test(msg) ? 'place_timeout' : 'place_failed', { detail: msg });
    }
  }

  async useItem(args: Args, ctx?: JobContext | null): Promise<ActionResult> {
    throwIfInterrupted(ctx);
    const bot = this.bot();
    if (!bot) return this.notConnected();
    const before = this.snapshot();
    const offhand = args.offhand === true;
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
    const snapshot = this.perception.resolveEntitySnapshot(handle, true);
    if (!snapshot) {
      const remembered = this.perception.observed.getEntity(handle);
      return this.failure(before, remembered ? 'target_not_visible' : 'unknown_target');
    }
    if (snapshot.record.kind === 'item' || snapshot.record.kind === 'other') {
      return this.failure(before, 'invalid_target', { kind: snapshot.record.kind });
    }
    const height = Number((snapshot.entity as BotEntity & { height?: number }).height ?? 1.8);
    const center: Vec3Like = {
      x: snapshot.entity.position.x,
      y: snapshot.entity.position.y + Math.max(0.3, height * 0.6),
      z: snapshot.entity.position.z,
    };
    const dist = distance(this.eyePosition(bot), center);
    if (dist > this.config.limits.entity_reach + 0.01) {
      return this.failure(before, 'out_of_reach', { distance: round1(dist), max: this.config.limits.entity_reach });
    }
    try {
      await this.lookAtPoint(bot, center, ctx);
      await this.humanizer.attackCooldown(this.lastAttackAt, ctx);
      await this.humanizer.pause('action', ctx);
      bot.attack(snapshot.entity);
      this.lastAttackAt = Date.now();
      await this.humanizer.pause('action', ctx);
      return this.finish(before, true, null, { target: handle, entity: snapshot.record.name });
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
    if (!this.perception.isBlockVisibleNow(pos) && !this.perception.observed.getBlock(this.perception.dimension(), pos.x, pos.y, pos.z)) {
      return this.failure(before, 'not_visible');
    }
    const block = bot.blockAt(new Vec3(pos.x, pos.y, pos.z));
    if (!block) return this.failure(before, 'block_not_loaded');
    const name = block.name;
    const isContainer = CONTAINER_BLOCKS.has(name) || name.endsWith('_shulker_box');
    if (!isContainer) return this.failure(before, 'not_a_container', { block: name });
    if (bot.currentWindow) return this.failure(before, 'window_already_open', { suggest: 'Close the open window first.' });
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

  // ---------- Trusted built-ins ----------

  private async resolveGotoTarget(target: unknown): Promise<
    | { ok: true; destination: Vec3Like; label: string; goalRange: number; entityVisible: boolean }
    | { ok: false; reason: string }
  > {
    if (typeof target === 'string') {
      if (target.startsWith('mob_')) {
        const snap = this.perception.resolveEntitySnapshot(target, true);
        if (!snap) {
          return { ok: false, reason: this.perception.observed.getEntity(target) ? 'target_not_visible' : 'unknown_target' };
        }
        return {
          ok: true,
          destination: { x: snap.entity.position.x, y: snap.entity.position.y, z: snap.entity.position.z },
          label: `entity:${snap.record.name}`,
          goalRange: 2,
          entityVisible: true,
        };
      }
      if (target.startsWith('blk_')) {
        const resolved = this.resolveBlockTarget(target);
        if (!resolved.ok) return resolved;
        return { ok: true, destination: resolved.pos, label: `block:${target}`, goalRange: 1.5, entityVisible: false };
      }
      const wp = await this.memory.getWaypoint(target.toLowerCase());
      if (!wp) return { ok: false, reason: 'waypoint_not_found' };
      return { ok: true, destination: wp.position, label: `waypoint:${wp.name}`, goalRange: 1, entityVisible: false };
    }
    if (isFiniteVec(target)) {
      return { ok: true, destination: { x: Math.floor(target.x), y: Math.floor(target.y), z: Math.floor(target.z) }, label: 'position', goalRange: 1, entityVisible: false };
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

  private configureMovements(bot: Bot): MovementsInstance {
    const movements = new Movements(bot);
    movements.canDig = false;
    movements.allow1by1towers = false;
    movements.allowFreeMotion = false;
    movements.allowParkour = false;
    movements.allowSprinting = true;
    movements.canOpenDoors = false;
    movements.scafoldingBlocks = [];
    movements.maxDropDown = 3;
    const registry = bot.registry as unknown as { blocksByName?: Record<string, { id: number } | undefined> };
    for (const name of ['lava', 'flowing_lava', 'fire', 'soul_fire', 'magma_block', 'sweet_berry_bush', 'cactus', 'powder_snow', 'campfire', 'soul_campfire', 'wither_rose']) {
      const block = registry.blocksByName?.[name];
      if (block) movements.blocksToAvoid.add(block.id);
    }
    return movements;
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
    const isBlockHandle = typeof args.target === 'string' && args.target.startsWith('blk_');
    if (!this.goalIsKnown(resolved.destination, resolved.entityVisible, isBlockHandle)) {
      return this.failure(before, 'goal_not_observed', {
        note: 'goto only accepts goals in the observed map or in the current view. Look toward the place first, or use a known waypoint.',
      });
    }
    const pf = (bot as Bot & { pathfinder?: { setMovements(m: MovementsInstance): void; goto(goal: unknown): Promise<void>; setGoal(goal: unknown): void; stop(): void; thinkTimeout: number; tickTimeout: number } }).pathfinder;
    if (!pf) return this.failure(before, 'pathfinder_unavailable');
    try {
      const movements = this.configureMovements(bot);
      pf.setMovements(movements);
      pf.thinkTimeout = 5000;
      pf.tickTimeout = 40;
      (pf as unknown as { searchRadius: number }).searchRadius = 48;
      const goal = new goals.GoalNear(Math.floor(resolved.destination.x), Math.floor(resolved.destination.y), Math.floor(resolved.destination.z), range);
      let aborted = false;
      const onAbort = (): void => {
        aborted = true;
        try {
          pf.setGoal(null);
          pf.stop();
          bot.clearControlStates();
        } catch {
          // no-op
        }
      };
      if (ctx) ctx.signal.addEventListener('abort', onAbort, { once: true });
      try {
        await raceAbort(pf.goto(goal as never), ctx);
      } finally {
        if (ctx) ctx.signal.removeEventListener('abort', onAbort);
        if (!aborted) {
          try {
            bot.clearControlStates();
          } catch {
            // no-op
          }
        }
      }
      const now = bot.entity.position;
      const remaining = distance(now, resolved.destination);
      return this.finish(before, true, null, {
        target: resolved.label,
        reached: remaining <= range + 2.0,
        remaining_blocks: round1(remaining),
      });
    } catch (error) {
      if (error instanceof Interrupt) throw error;
      const msg = errorMessage(error);
      if (/no path|noPath|timeout|timed out|stuck|goal was changed/i.test(msg)) {
        return this.failure(before, 'no_path', { detail: msg, target: resolved.label });
      }
      return this.failure(before, 'goto_failed', { detail: msg, target: resolved.label });
    }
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
    let collected = 0;
    const attempted = new Set<string>();
    try {
      for (let round = 0; round < 12; round += 1) {
        this.perception.refresh(true);
        const records = this.perception.observed.listEntities(this.perception.dimension(), { inViewOnly: true, limit: 40 });
        const candidates = records
          .filter((r) => r.kind === 'item' && distance(bot.entity.position, r) <= radius && !attempted.has(r.handle))
          .sort((a, b) => distance(bot.entity.position, a) - distance(bot.entity.position, b));
        const candidate = candidates[0];
        if (!candidate) break;
        attempted.add(candidate.handle);
        const snap = this.perception.resolveEntitySnapshot(candidate.handle, true);
        if (!snap) continue;
        const rawId = snap.rawId;
        const invBefore = this.inventorySignature(bot);
        const go = await this.goto({ target: candidate.handle, range: 0.8 }, ctx);
        if (!go.ok) {
          return this.failure(before, String(go.reason ?? 'no_path'), { collected, target: candidate.handle });
        }
        for (let i = 0; i < 25; i += 1) {
          const stillThere = Boolean(bot.entities?.[rawId]);
          const invChanged = this.inventorySignature(bot) !== invBefore;
          if (!stillThere || invChanged) {
            collected += 1;
            break;
          }
          await delay(100, ctx);
        }
        this.perception.refresh(true);
      }
      const summary = collected === 0 ? 'No visible dropped items found nearby.' : `Collected ${collected} dropped item stack(s).`;
      return this.finish(before, true, null, { collected, note: summary });
    } catch (error) {
      if (error instanceof Interrupt) throw error;
      return this.failure(before, 'collect_failed', { detail: errorMessage(error), collected });
    }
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
    if (!choice.item) return this.failure(before, choice.reason ?? 'no_suitable_tool', blockName ? { block: blockName } : {});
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
    try {
      let recipes = bot.recipesFor(itemData.id, null, count, null);
      let tableBlock: BotBlock | null = null;
      let tableUsed = false;
      if (recipes.length === 0) {
        const allRecipes = bot.recipesAll(itemData.id, null, true);
        if (allRecipes.length === 0) return this.failure(before, 'no_recipe', { item: itemName });
        const tables = this.perception.observed.findBlocks(this.perception.dimension(), bot.entity.position, this.config.limits.max_reach + 1, (n) => n === 'crafting_table', 16);
        const eye = this.eyePosition(bot);
        for (const table of tables) {
          if (distance(eye, this.blockCenter(table)) > this.config.limits.max_reach + 0.01) continue;
          if (!this.perception.isBlockVisibleNow(table)) continue;
          const block = bot.blockAt(new Vec3(table.x, table.y, table.z));
          if (block) {
            tableBlock = block;
            break;
          }
        }
        if (!tableBlock) return this.failure(before, 'crafting_table_not_found', { item: itemName, note: 'This recipe needs a crafting table within reach that you have observed.' });
        recipes = bot.recipesFor(itemData.id, null, count, tableBlock);
        tableUsed = true;
        if (recipes.length === 0) return this.failure(before, 'missing_ingredients', { item: itemName });
      }
      const recipe = recipes[0];
      const resultPerCraft = Number((recipe.result as { count?: number } | undefined)?.count ?? 1);
      const times = Math.ceil(count / Math.max(1, resultPerCraft));
      if (tableBlock) {
        await this.lookAtPoint(bot, this.blockCenter(tableBlock.position as Vec3Like), ctx);
        await this.humanizer.pause('action', ctx);
      }
      await raceAbort(withTimeout(bot.craft(recipe, times, tableBlock ?? undefined), 20000, 'craft_timeout'), ctx);
      await this.humanizer.pause('action', ctx);
      return this.finish(before, true, null, {
        item: itemName,
        requested: count,
        crafts: times,
        expected_output: times * resultPerCraft,
        table_used: tableUsed,
      });
    } catch (error) {
      if (error instanceof Interrupt) throw error;
      const msg = errorMessage(error);
      if (/missing ingredient/i.test(msg)) return this.failure(before, 'missing_ingredients', { item: itemName });
      if (/timeout|timed out/i.test(msg)) return this.failure(before, 'craft_timeout', { item: itemName });
      return this.failure(before, 'craft_failed', { detail: msg, item: itemName });
    }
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

    const furnaceBlock = this.nearestVisibleFurnace(bot, 'furnace');
    if (!furnaceBlock) return this.failure(before, 'furnace_not_found', { note: 'A furnace must be observed and within reach.' });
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
      let lastCollectedAt = Date.now();
      while (collected < count && Date.now() < deadline) {
        throwIfInterrupted(ctx);
        const out = furnace.outputItem() as BotItem | null;
        if (out && out.count > 0) {
          const taken = await raceAbort(furnace.takeOutput(), ctx);
          collected += (taken as BotItem | undefined)?.count ?? out.count;
          lastCollectedAt = Date.now();
          await delay(150, ctx);
          continue;
        }
        if (bot.currentWindow !== furnace) break;
        await delay(250, ctx);
      }
      const ok = collected >= count;
      const extra: Record<string, unknown> = {
        input: recipe.input,
        output: recipe.output,
        requested: count,
        collected,
        fuel: fuelName,
        fuel_used: fuelCount,
      };
      if (!ok) {
        if (bot.currentWindow !== furnace) return this.failure(before, 'furnace_closed', { ...extra, collected, note: 'Furnace window closed before smelting finished.' });
        if (Date.now() - lastCollectedAt > 0 && Date.now() >= deadline) {
          return this.failure(before, 'smelt_timeout', { ...extra, detail: 'Timed out waiting for furnace output.' });
        }
        return this.failure(before, 'smelt_incomplete', extra);
      }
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
      if (!this.perception.isBlockVisibleNow(resolved.pos)) return this.failure(before, 'not_visible');
      bedPos = resolved.pos;
      bedBlock = block;
    } else {
      const beds = this.perception.observed.findBlocks(this.perception.dimension(), bot.entity.position, 8, (name) => name.endsWith('_bed'), 16);
      const eye = this.eyePosition(bot);
      for (const bed of beds) {
        const dist = distance(eye, this.blockCenter(bed));
        if (dist > this.config.limits.max_reach + 0.01) continue;
        if (!this.perception.isBlockVisibleNow(bed)) continue;
        const block = bot.blockAt(new Vec3(bed.x, bed.y, bed.z));
        if (block) {
          bedPos = { x: bed.x, y: bed.y, z: bed.z };
          bedBlock = block;
          break;
        }
      }
      if (!bedPos || !bedBlock) return this.failure(before, 'bed_not_found', { note: 'A bed must be observed, visible and within reach.' });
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
      case 'wait': return this.wait(args, ctx);
      case 'goto': return this.goto(args, ctx);
      case 'collectDrops': return this.collectDrops(args, ctx);
      case 'eat': return this.eat(args, ctx);
      case 'equipBestTool': return this.equipBestTool(args, ctx);
      case 'craft': return this.craft(args, ctx);
      case 'smelt': return this.smelt(args, ctx);
      case 'sleep': return this.sleep(args, ctx);
      case 'status': return this.status();
      case 'lookAround': return this.lookAround();
      case 'scan': return this.scan(String(args.name ?? ''), asNumber(args.radius) ?? undefined);
      case 'inspect': return this.inspect(args.target as string | Vec3Like);
      case 'recall': return this.recall(String(args.query ?? ''));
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
