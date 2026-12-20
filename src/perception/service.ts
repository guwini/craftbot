import minecraftData from 'minecraft-data';
import type { IndexedData } from 'minecraft-data';
import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import type { AppConfig, PerceptionMode } from '../config.js';
import { Humanizer } from '../actions/humanize.js';
import { throwIfInterrupted, type JobContext } from '../runtime/context.js';
import type { EventBus } from '../runtime/events.js';
import { uniqueId } from '../util/ids.js';
import {
  distance,
  fromBotAngles,
  isFiniteVec,
  relativeBearingDeg,
  relativeTo,
  round1,
  roundVec,
  yawPitchTo,
  type RelativePosition,
  type Vec3Like,
} from '../util/geometry.js';
import type { Goal, NoteEntry, WorldMemory } from '../memory/worldMemory.js';
import type { ObservedBlock, ObservedBlockInput, ObservedEntity, ObservedMap, EntityKind } from './observedMap.js';
import { classifyFootingColumn, footingOffsets, formatFooting, type FootingCell } from './footing.js';
import { formatStatus, type EquipmentView, type HotbarSlot, type RawStatus } from './profile.js';
import { interpretSound } from './sounds.js';
import {
  floodVisibleBlocks,
  hasLineOfSightVoxel,
  isInFov,
  visibilityConfigFrom,
  type ViewPose,
  type VisibilityConfig,
} from './visibility.js';

type BotBlock = NonNullable<ReturnType<Bot['blockAt']>>;
type BotEntity = Bot['entity'];

interface BlockHandleEntry {
  dimension: string;
  position: Vec3Like;
  touchedAt: number;
}

interface EntityHandleEntry {
  handle: string;
  lastSeenAt: number;
}

interface CachedBlockInfo {
  name: string | null;
  opaque: boolean;
  at: number;
}

interface LastSweep {
  key: string;
  at: number;
  blocks: ObservedBlockInput[];
  entities: ObservedEntity[];
  stepCount: number;
  truncated: boolean;
  visited: number;
  signature: string;
}

/** Blocks older than this are marked stale in scan and inspect results. */
const STALE_BLOCK_SECONDS = 60;
/** A look-around sweep at the same block cell is reused for this long. */
const SWEEP_CACHE_MS = 60000;

export interface ActionResultBase {
  ok: boolean;
  reason?: string;
  [key: string]: unknown;
}

export interface EntitySnapshot {
  rawId: number;
  entity: BotEntity;
  handle: string;
  record: ObservedEntity;
}

export function isVisionTransparent(block: { name: string; boundingBox?: string; transparent?: boolean }): boolean {
  if (block.name.includes('leaves')) return false;
  if (block.name === 'lava' || block.name === 'flowing_lava') return false;
  if (block.boundingBox === 'empty') return true;
  return Boolean(block.transparent);
}

/**
 * The only component that reads raw bot world/entity state. Its public
 * outputs are filtered by FOV, line of sight, opaque handles and the profile.
 */
export class PerceptionService {
  private readonly mcData: IndexedData;
  private readonly visCfg: VisibilityConfig;
  private readonly humanizer: Humanizer;
  private readonly rawToHandle = new Map<number, EntityHandleEntry>();
  private readonly blockHandles = new Map<string, BlockHandleEntry>();
  private readonly blockHandleByPos = new Map<string, string>();
  private lastRefreshAt = 0;
  private lastBlockRefreshAt = 0;
  private lastBlockPose: { x: number; y: number; z: number; yaw: number; pitch: number; dimension: string } | null = null;
  private readonly blockInfoCache = new Map<string, CachedBlockInfo>();
  private blockInfoDimension = '';
  private readonly blockInfoTtlMs = 5000;
  private lastSweep: LastSweep | null = null;
  private readonly lastQuery = new Map<string, { signature: string; repeats: number }>();
  private visibleBlocks: ObservedBlockInput[] = [];
  private visibleEntityHandles = new Set<string>();
  private hostileInView = new Set<string>();
  private floodTruncated = false;
  private floodVisited = 0;

  constructor(
    private readonly config: AppConfig,
    private readonly getBot: () => Bot | null,
    private readonly isConnected: () => boolean,
    readonly observed: ObservedMap,
    private readonly memory: WorldMemory,
    private readonly events: EventBus,
  ) {
    this.mcData = minecraftData(config.server.version);
    this.visCfg = visibilityConfigFrom(config.perception);
    this.humanizer = new Humanizer(config.humanize);
  }

  get mode(): PerceptionMode {
    return this.config.perception.mode;
  }

  get visibility(): VisibilityConfig {
    return this.visCfg;
  }

  dimension(): string {
    const bot = this.getBot();
    return bot?.game?.dimension ?? 'overworld';
  }

  pose(): ViewPose | null {
    const bot = this.getBot();
    if (!bot || !this.isConnected() || !bot.entity?.position) return null;
    const look = fromBotAngles(bot.entity.yaw ?? 0, bot.entity.pitch ?? 0);
    return {
      eye: { x: bot.entity.position.x, y: bot.entity.position.y + 1.62, z: bot.entity.position.z },
      yaw: look.yaw,
      pitch: look.pitch,
    };
  }

  private botEye(): Vec3Like | null {
    return this.pose()?.eye ?? null;
  }

  private eyeVec(): Vec3 {
    const eye = this.botEye();
    return eye ? new Vec3(eye.x, eye.y, eye.z) : new Vec3(0, 0, 0);
  }

  private cachedBlockInfo(bot: Bot, x: number, y: number, z: number, now = Date.now()): CachedBlockInfo {
    const key = `${x},${y},${z}`;
    const cached = this.blockInfoCache.get(key);
    if (cached && now - cached.at <= this.blockInfoTtlMs) return cached;
    const block = bot.blockAt(new Vec3(x, y, z));
    const info: CachedBlockInfo = block
      ? { name: block.name, opaque: !isVisionTransparent(block), at: now }
      : { name: null, opaque: true, at: now };
    if (this.blockInfoCache.size >= 60000) this.blockInfoCache.clear();
    this.blockInfoCache.set(key, info);
    return info;
  }

  private syncBlockCacheDimension(dimension: string): void {
    if (this.blockInfoDimension === dimension) return;
    this.blockInfoCache.clear();
    this.blockInfoDimension = dimension;
    this.lastBlockPose = null;
    this.lastSweep = null;
  }

  private opaqueOracle(bot: Bot, now = Date.now()): (x: number, y: number, z: number) => boolean {
    return (x, y, z) => this.cachedBlockInfo(bot, x, y, z, now).opaque;
  }

  private isSolidBlockName(name: string): boolean {
    if (name === 'air' || name === 'cave_air' || name === 'void_air' || name === 'water' || name === 'flowing_water' || name === 'lava' || name === 'flowing_lava') return false;
    const data = this.mcData.blocksByName[name];
    return data?.boundingBox === 'block';
  }

  private rememberBlockInfo(position: Vec3Like, name: string): void {
    const x = Math.floor(position.x);
    const y = Math.floor(position.y);
    const z = Math.floor(position.z);
    const data = this.mcData.blocksByName[name];
    const transparent = (data as { transparent?: boolean } | undefined)?.transparent;
    const opaque = !isVisionTransparent({
      name,
      ...(data?.boundingBox ? { boundingBox: data.boundingBox } : {}),
      ...(transparent !== undefined ? { transparent } : {}),
    });
    this.blockInfoCache.set(`${x},${y},${z}`, { name, opaque, at: Date.now() });
  }

  private invalidateBlockInfo(position: Vec3Like): void {
    this.blockInfoCache.delete(`${Math.floor(position.x)},${Math.floor(position.y)},${Math.floor(position.z)}`);
  }

  private repeatNote(key: string, signature: string): { unchanged?: boolean; repeat_count?: number; hint?: string } {
    const prev = this.lastQuery.get(key);
    if (prev && prev.signature === signature) {
      prev.repeats += 1;
      return {
        unchanged: true,
        repeat_count: prev.repeats,
        hint: 'Same result as the previous call. Move, look elsewhere, or act on what you already have instead of repeating this query.',
      };
    }
    if (this.lastQuery.size > 200) this.lastQuery.clear();
    this.lastQuery.set(key, { signature, repeats: 1 });
    return {};
  }

  private biomeName(bot: Bot): string {
    try {
      const pos = bot.entity.position.floored();
      const block = bot.blockAt(new Vec3(pos.x, pos.y, pos.z)) as (BotBlock & { biome?: { id?: number; name?: string } | number }) | null;
      if (!block) return 'unknown';
      const biome = block.biome;
      if (typeof biome === 'object' && biome?.name) return biome.name.replace(/^minecraft:/, '');
      const id = typeof biome === 'number' ? biome : biome?.id;
      if (typeof id === 'number') return this.mcData.biomes[id]?.name ?? 'unknown';
      return 'unknown';
    } catch {
      return 'unknown';
    }
  }

  private lightLevel(bot: Bot): number {
    try {
      const block = bot.blockAt(bot.entity.position.floored());
      const value = (block as (BotBlock & { light?: number; skyLight?: number }) | null)?.light
        ?? (block as (BotBlock & { light?: number; skyLight?: number }) | null)?.skyLight
        ?? 0;
      return Number(value) || 0;
    } catch {
      return 0;
    }
  }

  rawStatus(): RawStatus | null {
    const bot = this.getBot();
    if (!bot || !this.isConnected() || !bot.entity) return null;
    const pos = bot.entity.position;
    const slots = bot.inventory?.slots ?? [];
    const hotbar: HotbarSlot[] = [];
    for (let i = 0; i < 9; i += 1) {
      const item = slots[36 + i] as { name?: string; count?: number } | null | undefined;
      hotbar.push({ slot: i + 1, item: item?.name ?? null, count: item?.count ?? 0 });
    }
    const heldFromSlot = hotbar[bot.quickBarSlot ?? 0];
    const held = bot.heldItem as { name?: string; count?: number } | null;
    const heldItem = held?.name
      ? { name: held.name, count: held.count ?? 1 }
      : heldFromSlot?.item
        ? { name: heldFromSlot.item, count: heldFromSlot.count }
        : null;
    const armorItem = (slot: number): string | null => {
      const item = slots[slot] as { name?: string } | null | undefined;
      return item?.name ?? null;
    };
    const armor: EquipmentView = {
      head: armorItem(5),
      chest: armorItem(6),
      legs: armorItem(7),
      feet: armorItem(8),
      offhand: armorItem(45),
    };
    const feetBlock = bot.blockAt(new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z))) as BotBlock | null;
    const inWater = Boolean((bot.entity as BotEntity & { isInWater?: boolean }).isInWater) || feetBlock?.name === 'water';
    const timeTicks = Number(bot.time?.timeOfDay ?? 0);
    const weather: RawStatus['weather'] = bot.isRaining ? (Number(bot.thunderState) > 0 ? 'thunder' : 'rain') : 'clear';
    const look = fromBotAngles(bot.entity.yaw ?? 0, bot.entity.pitch ?? 0);
    return {
      connected: true,
      username: bot.username ?? this.config.server.username,
      version: bot.version ?? this.config.server.version,
      health: Number(bot.health ?? 20),
      food: Number(bot.food ?? 20),
      oxygen: Number(bot.oxygenLevel ?? 300),
      position: { x: pos.x, y: pos.y, z: pos.z },
      yaw: look.yaw,
      pitch: look.pitch,
      timeTicks,
      day: Number(bot.time?.day ?? 0),
      weather,
      dimension: this.dimension(),
      biome: this.biomeName(bot),
      lightLevel: this.lightLevel(bot),
      heldItem,
      selectedSlot: (bot.quickBarSlot ?? 0) + 1,
      hotbar,
      armor,
      onGround: Boolean(bot.entity.onGround),
      inWater,
      gameMode: bot.game?.gameMode ?? 'survival',
    };
  }

  status(): Record<string, unknown> {
    const raw = this.rawStatus();
    if (!raw) return { ok: false, reason: 'not_connected', connected: false };
    const formatted = formatStatus(raw, this.mode);
    const footing = this.footing();
    if (footing) formatted.footing = footing;
    return formatted;
  }

  // ---------- Handles ----------

  issueBlockHandle(dimension: string, position: Vec3Like): string {
    const floored = { x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) };
    const posKey = `${dimension}:${floored.x},${floored.y},${floored.z}`;
    const existing = this.blockHandleByPos.get(posKey);
    const now = Date.now();
    if (existing) {
      const entry = this.blockHandles.get(existing);
      if (entry) entry.touchedAt = now;
      return existing;
    }
    const handle = uniqueId('blk');
    this.blockHandles.set(handle, { dimension, position: floored, touchedAt: now });
    this.blockHandleByPos.set(posKey, handle);
    if (this.blockHandles.size > 6000) {
      const sorted = [...this.blockHandles.entries()].sort((a, b) => a[1].touchedAt - b[1].touchedAt);
      for (const [oldHandle, entry] of sorted.slice(0, 1000)) {
        this.blockHandles.delete(oldHandle);
        this.blockHandleByPos.delete(`${entry.dimension}:${entry.position.x},${entry.position.y},${entry.position.z}`);
      }
    }
    return handle;
  }

  resolveBlockHandle(handle: string): { dimension: string; position: Vec3Like } | null {
    const entry = this.blockHandles.get(handle);
    return entry ? { dimension: entry.dimension, position: entry.position } : null;
  }

  private issueEntityHandle(rawId: number, now: number): string {
    const existing = this.rawToHandle.get(rawId);
    if (existing) {
      existing.lastSeenAt = now;
      return existing.handle;
    }
    const handle = uniqueId('mob');
    this.rawToHandle.set(rawId, { handle, lastSeenAt: now });
    return handle;
  }

  private entityKind(entity: BotEntity): EntityKind {
    const rawName = String(entity.name ?? '').toLowerCase();
    if (rawName === 'player' || entity.type === 'player') return 'player';
    if (rawName === 'item' || entity.name === 'item') return 'item';
    const data = this.mcData.entitiesByName[rawName];
    const type = String(data?.type ?? entity.type ?? '').toLowerCase();
    const category = String(data?.category ?? '').toLowerCase();
    if (type === 'hostile' || category.includes('hostile') || category.includes('monster')) return 'hostile';
    if (type === 'passive' || type === 'animal' || category.includes('passive') || category.includes('creature')) return 'passive';
    return 'other';
  }

  // ---------- Refresh ----------

  private isEntityVisible(entity: BotEntity, pose: ViewPose, opaque: (x: number, y: number, z: number) => boolean): { visible: boolean; target: Vec3Like; distance: number } {
    if (!entity.position) return { visible: false, target: { x: 0, y: 0, z: 0 }, distance: Infinity };
    const height = Number((entity as BotEntity & { height?: number }).height ?? 1.8);
    const target: Vec3Like = {
      x: entity.position.x,
      y: entity.position.y + Math.max(0.3, height * 0.6),
      z: entity.position.z,
    };
    const distance = Math.hypot(target.x - pose.eye.x, target.y - pose.eye.y, target.z - pose.eye.z);
    const visible = distance <= this.visCfg.entityViewDistance
      && isInFov(target, pose, this.visCfg)
      && hasLineOfSightVoxel(pose.eye, target, opaque);
    return { visible, target, distance };
  }

  /** Refresh observed blocks and entities from the current first-person view. */
  refresh(force = false, persist = true): void {
    const bot = this.getBot();
    if (!bot || !this.isConnected() || !bot.entity?.position) return;
    const now = Date.now();
    if (!force && now - this.lastRefreshAt < this.config.perception.refresh_ms) return;
    const pose = this.pose();
    if (!pose) return;
    const dimension = this.dimension();
    this.syncBlockCacheDimension(dimension);
    const yaw = pose.yaw;
    const pitch = pose.pitch;
    const feet = bot.entity.position;

    // Blocks: flood-fill culling inside the FOV. Expensive, so reuse unless
    // the pose changed enough to matter. Standing still does not re-scan.
    const movedEnough = !this.lastBlockPose
      || this.lastBlockPose.dimension !== dimension
      || Math.hypot(feet.x - this.lastBlockPose.x, feet.z - this.lastBlockPose.z) > 0.75
      || Math.abs(feet.y - this.lastBlockPose.y) > 0.75
      || Math.abs(yaw - this.lastBlockPose.yaw) > 0.12
      || Math.abs(pitch - this.lastBlockPose.pitch) > 0.12;
    const opaque = this.opaqueOracle(bot, now);

    if (force || movedEnough) {
      const flood = floodVisibleBlocks({
        pose,
        config: this.visCfg,
        isOpaque: opaque,
        maxCells: this.config.perception.max_visible_cells,
      });
      const visible: ObservedBlockInput[] = [];
      for (const b of flood.blocks) {
        const info = this.cachedBlockInfo(bot, b.x, b.y, b.z, now);
        if (info.name === null || !info.opaque) continue;
        visible.push({ x: b.x, y: b.y, z: b.z, name: info.name });
      }
      this.visibleBlocks = visible;
      this.floodTruncated = flood.truncated;
      this.floodVisited = flood.visitedCells;
      this.lastBlockRefreshAt = now;
      this.lastBlockPose = { x: feet.x, y: feet.y, z: feet.z, yaw, pitch, dimension };
      if (persist) this.observed.upsertBlocks(dimension, visible, now);
    }

    // Entities: FOV + DDA line-of-sight each refresh.
    const rawEntities = bot.entities ?? {};
    const visibleHandles = new Set<string>();
    const newlyVisibleHostiles: Array<{ handle: string; name: string; distance: number; label: string }> = [];
    for (const raw of Object.values(rawEntities)) {
      if (!raw || raw === bot.entity || raw.id === bot.entity.id) continue;
      if (!raw.position) continue;
      const check = this.isEntityVisible(raw, pose, opaque);
      if (!check.visible) continue;
      const handle = this.issueEntityHandle(raw.id, now);
      const kind = this.entityKind(raw);
      const rawName = String(raw.name ?? 'unknown');
      const playerName = kind === 'player' ? String((raw as BotEntity & { username?: string }).username ?? rawName) : null;
      const name = kind === 'player' ? 'player' : rawName;
      const dx = raw.position.x - feet.x;
      const dz = raw.position.z - feet.z;
      const bearing = relativeBearingDeg(yaw, dx, dz);
      const distance = round1(Math.hypot(raw.position.x - feet.x, raw.position.y - feet.y, raw.position.z - feet.z));
      const record: ObservedEntity = {
        handle,
        dimension,
        name,
        kind,
        x: round1(raw.position.x),
        y: round1(raw.position.y),
        z: round1(raw.position.z),
        first_seen_at: now,
        last_seen_at: now,
        seen_count: 1,
        last_distance: distance,
        bearing: Math.round(bearing),
        in_view: true,
        player_name: playerName,
        confidence: 1,
        last_seen_ago_s: 0,
      };
      this.observed.upsertEntity({
        handle,
        dimension,
        name,
        kind,
        x: record.x,
        y: record.y,
        z: record.z,
        last_distance: distance,
        bearing: record.bearing,
        player_name: playerName,
        seen_at: now,
      });
      visibleHandles.add(handle);
      if (kind === 'hostile' && !this.hostileInView.has(handle)) {
        newlyVisibleHostiles.push({
          handle,
          name,
          distance: relativeTo(feet, yaw, raw.position).distance,
          label: typeLabel(rawName),
        });
      }
    }
    this.visibleEntityHandles = visibleHandles;
    this.hostileInView = new Set([...this.hostileInView].filter((h) => visibleHandles.has(h)));
    for (const item of newlyVisibleHostiles) {
      this.hostileInView.add(item.handle);
      const rel = this.observed.getEntity(item.handle, now);
      const relative = rel ? relativeTo(feet, yaw, rel) : null;
      this.events.emit('hostile_entered_view', {
        handle: item.handle,
        name: item.name,
        label: item.label,
        distance: item.distance,
        ...(relative ? { direction: relative.direction, ...(this.mode !== 'strict' ? { bearing_deg: relative.bearing_deg } : {}), up: relative.up } : {}),
      });
    }
    this.observed.markNotInView(dimension, [...visibleHandles]);

    for (const [rawId, entry] of this.rawToHandle) {
      if (now - entry.lastSeenAt > 60000) this.rawToHandle.delete(rawId);
    }
    this.lastRefreshAt = now;
  }

  // ---------- Visibility helpers for actions ----------

  isOpaqueCellNow(x: number, y: number, z: number): boolean {
    const bot = this.getBot();
    if (!bot) return true;
    const block = bot.blockAt(new Vec3(x, y, z));
    if (!block) return true;
    return !isVisionTransparent(block);
  }

  isBlockVisibleNow(position: Vec3Like): boolean {
    const pose = this.pose();
    if (!pose) return false;
    const center: Vec3Like = { x: Math.floor(position.x) + 0.5, y: Math.floor(position.y) + 0.5, z: Math.floor(position.z) + 0.5 };
    const dist = Math.hypot(center.x - pose.eye.x, center.y - pose.eye.y, center.z - pose.eye.z);
    if (dist > this.visCfg.blockViewDistance + 1) return false;
    if (!isInFov(center, pose, this.visCfg)) return false;
    return hasLineOfSightVoxel(pose.eye, center, this.opaqueOracle(this.getBot() as Bot));
  }

  /**
   * True when the eye can see the point without another block in the way.
   * Ignores facing, so actions can turn toward a target before acting.
   */
  hasLineOfSightToPoint(point: Vec3Like): boolean {
    const bot = this.getBot();
    const pose = this.pose();
    if (!bot || !pose) return false;
    const dist = Math.hypot(point.x - pose.eye.x, point.y - pose.eye.y, point.z - pose.eye.z);
    if (dist > this.visCfg.blockViewDistance + 1) return false;
    return hasLineOfSightVoxel(pose.eye, point, this.opaqueOracle(bot));
  }

  /** True when the block center is in line of sight, regardless of current facing. */
  hasLineOfSightToBlock(position: Vec3Like): boolean {
    const center: Vec3Like = { x: Math.floor(position.x) + 0.5, y: Math.floor(position.y) + 0.5, z: Math.floor(position.z) + 0.5 };
    return this.hasLineOfSightToPoint(center);
  }

  /** Smoothly turn the bot toward a world point (Minecraft angles via Humanizer). */
  private async turnTowardPoint(bot: Bot, point: Vec3Like, ctx?: JobContext | null): Promise<void> {
    const pose = this.pose();
    if (!pose) return;
    const angles = yawPitchTo(pose.eye, point);
    await this.humanizer.smoothLook(bot, angles.yaw, angles.pitch, ctx);
  }

  blockNameAt(position: Vec3Like): string | null {
    const bot = this.getBot();
    if (!bot) return null;
    const block = bot.blockAt(new Vec3(position.x, position.y, position.z));
    return block?.name ?? null;
  }

  blockDataAt(position: Vec3Like): {
    name: string;
    displayName: string;
    diggable: boolean;
    hardness: number | null;
    requiresTool: boolean;
    solid: boolean;
    liquid: boolean;
  } | null {
    const bot = this.getBot();
    if (!bot) return null;
    const block = bot.blockAt(new Vec3(position.x, position.y, position.z));
    if (!block) return null;
    const data = this.mcData.blocksByName[block.name];
    return {
      name: block.name,
      displayName: data?.displayName ?? block.displayName ?? block.name,
      diggable: Boolean(data?.diggable ?? block.diggable),
      hardness: data?.hardness ?? null,
      requiresTool: Boolean(data?.harvestTools && Object.keys(data.harvestTools).length > 0),
      solid: data?.boundingBox === 'block',
      liquid: block.name === 'water' || block.name === 'lava',
    };
  }

  markBlockObserved(position: Vec3Like, name?: string): string | null {
    const dimension = this.dimension();
    const resolvedName = name ?? this.blockNameAt(position);
    if (!resolvedName) return null;
    this.observed.updateBlock(dimension, position, resolvedName);
    this.rememberBlockInfo(position, resolvedName);
    this.lastSweep = null;
    return this.issueBlockHandle(dimension, position);
  }

  noteBlockRemoved(position: Vec3Like): void {
    this.observed.removeBlock(this.dimension(), position.x, position.y, position.z);
    this.invalidateBlockInfo(position);
    this.lastSweep = null;
  }

  resolveEntitySnapshot(handle: string, requireVisible = true): EntitySnapshot | null {
    const bot = this.getBot();
    if (!bot || !this.isConnected()) return null;
    let rawId: number | null = null;
    for (const [id, entry] of this.rawToHandle) {
      if (entry.handle === handle) {
        rawId = id;
        break;
      }
    }
    if (rawId === null) return null;
    const entity = bot.entities?.[rawId];
    if (!entity || !entity.position) return null;
    const record = this.observed.getEntity(handle);
    if (!record) return null;
    if (requireVisible) {
      const pose = this.pose();
      if (!pose) return null;
      const check = this.isEntityVisible(entity, pose, this.opaqueOracle(bot));
      if (!check.visible) return null;
    }
    return { rawId, entity, handle, record };
  }

  entityRelative(handleOrRecord: string | ObservedEntity, yaw?: number): RelativePosition | null {
    const bot = this.getBot();
    const pose = this.pose();
    if (!bot || !pose) return null;
    const record = typeof handleOrRecord === 'string' ? this.observed.getEntity(handleOrRecord) : handleOrRecord;
    if (!record) return null;
    return relativeTo(bot.entity.position, yaw ?? pose.yaw, record);
  }

  // ---------- Local terrain cues ----------

  /** Local terrain cues from blocks the bot can already see or feel beside it. */
  footing(): string | null {
    const bot = this.getBot();
    const pose = this.pose();
    if (!bot || !pose || !this.isConnected() || !bot.entity?.position) return null;
    const p = bot.entity.position;
    const fx = Math.floor(p.x);
    const fy = Math.floor(p.y);
    const fz = Math.floor(p.z);
    const entries = footingOffsets(pose.yaw).map(({ label, dx, dz }) => {
      const cx = fx + dx;
      const cz = fz + dz;
      const cellAt = (dy: number): FootingCell => {
        const block = bot.blockAt(new Vec3(cx, fy + dy, cz));
        if (!block) return { solid: false, liquid: null, name: null, unknown: true };
        if (block.name === 'water' || block.name === 'flowing_water') return { solid: false, liquid: 'water', name: block.name };
        if (block.name === 'lava' || block.name === 'flowing_lava') return { solid: false, liquid: 'lava', name: block.name };
        return { solid: this.isSolidBlockName(block.name), liquid: null, name: block.name };
      };
      return { label, column: classifyFootingColumn(cellAt) };
    });
    return formatFooting(entries);
  }

  /** True when moving in this control direction is blocked by a one-block step. */
  stepAhead(forward: number, strafe: number): { step_up: boolean; block: string | null } {
    const bot = this.getBot();
    const pose = this.pose();
    if (!bot || !pose || !this.isConnected() || !bot.entity?.position) return { step_up: false, block: null };
    if (Math.abs(forward) < 0.05 && Math.abs(strafe) < 0.05) return { step_up: false, block: null };
    const forwardX = -Math.sin(pose.yaw);
    const forwardZ = Math.cos(pose.yaw);
    const rightX = -Math.cos(pose.yaw);
    const rightZ = -Math.sin(pose.yaw);
    let mx = forwardX * forward + rightX * strafe;
    let mz = forwardZ * forward + rightZ * strafe;
    const len = Math.hypot(mx, mz);
    if (len < 1e-6) return { step_up: false, block: null };
    mx /= len;
    mz /= len;
    const dx = Math.round(mx);
    const dz = Math.round(mz);
    if (dx === 0 && dz === 0) return { step_up: false, block: null };
    const p = bot.entity.position;
    const fx = Math.floor(p.x);
    const fy = Math.floor(p.y);
    const fz = Math.floor(p.z);
    const wall = bot.blockAt(new Vec3(fx + dx, fy, fz + dz));
    if (!wall || !this.isSolidBlockName(wall.name)) return { step_up: false, block: null };
    const above = bot.blockAt(new Vec3(fx + dx, fy + 1, fz + dz));
    const headroom = bot.blockAt(new Vec3(fx, fy + 1, fz));
    if ((above && this.isSolidBlockName(above.name)) || (headroom && this.isSolidBlockName(headroom.name))) {
      return { step_up: false, block: wall.name };
    }
    return { step_up: true, block: wall.name };
  }

  private buildLookAroundResult(
    seenBlocks: ObservedBlockInput[],
    seenEntities: ObservedEntity[],
    bot: Bot,
    pose: ViewPose,
    stepCount: number,
    truncated: boolean,
    visited: number,
  ): { result: Record<string, unknown>; signature: string } {
    const dimension = this.dimension();
    const feet = bot.entity.position;
    const yaw = pose.yaw;
    const groups = new Map<string, { name: string; count: number; nearest: { pos: Vec3Like; distance: number } }>();
    for (const b of seenBlocks) {
      const center = { x: b.x + 0.5, y: b.y + 0.5, z: b.z + 0.5 };
      const dist = Math.hypot(center.x - pose.eye.x, center.y - pose.eye.y, center.z - pose.eye.z);
      const existing = groups.get(b.name);
      if (!existing) {
        groups.set(b.name, { name: b.name, count: 1, nearest: { pos: { x: b.x, y: b.y, z: b.z }, distance: dist } });
      } else {
        existing.count += 1;
        if (dist < existing.nearest.distance) existing.nearest = { pos: { x: b.x, y: b.y, z: b.z }, distance: dist };
      }
    }
    const sortedGroups = [...groups.values()].sort((a, b) => a.nearest.distance - b.nearest.distance);
    const blocks = sortedGroups.slice(0, 14).map((group) => {
      const rel = relativeTo(feet, yaw, { x: group.nearest.pos.x + 0.5, y: group.nearest.pos.y + 0.5, z: group.nearest.pos.z + 0.5 });
      return {
        name: group.name,
        count: group.count,
        nearest: {
          handle: this.issueBlockHandle(dimension, group.nearest.pos),
          distance: rel.distance,
          direction: rel.direction,
          up: rel.up,
          ...(this.mode !== 'strict' ? { position: group.nearest.pos } : {}),
        },
      };
    });

    const entities = seenEntities
      .map((record) => {
        const rel = relativeTo(feet, yaw, record);
        return {
          handle: record.handle,
          name: record.name,
          kind: record.kind,
          ...(record.player_name ? { player_name: record.player_name } : {}),
          distance: rel.distance,
          direction: rel.direction,
          ...(this.mode !== 'strict' ? { bearing_deg: rel.bearing_deg } : {}),
          up: rel.up,
          in_view: true,
          ...(this.mode !== 'strict' ? { position: roundVec(record, 2) } : {}),
        };
      })
      .sort((a, b) => a.distance - b.distance)
      .slice(0, 20);

    const parts: string[] = [];
    for (const b of blocks.slice(0, 5)) {
      parts.push(`${b.name} ×${b.count}, nearest ${b.nearest.distance}m ${b.nearest.direction}${b.nearest.up > 0.6 ? ` +${Math.round(b.nearest.up)} up` : b.nearest.up < -0.6 ? ` ${Math.round(b.nearest.up)} down` : ''}`);
    }
    for (const e of entities.slice(0, 4)) {
      if (e.kind === 'item') parts.push(`drop-off ${e.distance}m ${e.direction}`);
      else parts.push(`${e.name}${e.player_name ? `(${e.player_name})` : ''} ${e.distance}m ${e.direction}, in view`);
    }
    const summary = parts.length > 0 ? parts.join('; ') : 'nothing notable in view';
    const footing = this.footing();
    const result: Record<string, unknown> = {
      ok: true,
      profile: this.mode,
      summary,
      ...(footing ? { footing } : {}),
      blocks,
      entities,
      view: {
        horizontal_fov_deg: this.config.perception.horizontal_fov_deg,
        block_view_distance: this.config.perception.block_view_distance,
        entity_view_distance: this.config.perception.entity_view_distance,
        visible_block_types: sortedGroups.length,
        observed_blocks_in_view: seenBlocks.length,
        truncated,
        sample_cells: visited,
        full_turn: true,
        directions_checked: stepCount,
      },
    };
    const signature = JSON.stringify({
      blocks: seenBlocks.map((b) => `${b.x},${b.y},${b.z}:${b.name}`).sort(),
      entities: seenEntities.map((e) => e.handle).sort(),
    });
    return { result, signature };
  }

  // ---------- Scene queries ----------

  async lookAround(options: { restore_view?: boolean; refresh?: boolean } = {}, ctx?: JobContext | null): Promise<Record<string, unknown>> {
    this.refresh(false);
    const bot = this.getBot();
    const pose = this.pose();
    if (!bot || !pose || !this.isConnected()) return { ok: false, reason: 'not_connected' };
    const dimension = this.dimension();
    this.syncBlockCacheDimension(dimension);
    const feetStart = bot.entity.position;
    // Cache per block cell so small steps do not force another full spin.
    const cacheKey = `${dimension}:${Math.floor(feetStart.x)}:${Math.floor(feetStart.y)}:${Math.floor(feetStart.z)}`;
    const restoreView = options.restore_view === true;
    const forceRefresh = options.refresh === true;
    if (!forceRefresh && this.lastSweep && this.lastSweep.key === cacheKey && Date.now() - this.lastSweep.at <= SWEEP_CACHE_MS) {
      const sweep = this.lastSweep;
      const built = this.buildLookAroundResult(sweep.blocks, sweep.entities, bot, pose, sweep.stepCount, sweep.truncated, sweep.visited);
      const repeat = this.repeatNote('lookAround', built.signature);
      return { ...built.result, no_change: true, cached: true, restore_view: restoreView, ...repeat };
    }
    const baseYaw = pose.yaw;
    const basePitch = pose.pitch;
    const sweepPitch = 0.2;
    // Turn in steps no wider than the horizontal FOV so every direction is seen.
    const stepCount = Math.max(4, Math.min(12, Math.ceil(360 / Math.max(45, this.visCfg.horizontalFovDeg * 0.9))));
    const seenBlocks = new Map<string, ObservedBlockInput>();
    const seenEntities = new Map<string, ObservedEntity>();
    const collectView = (): void => {
      for (const b of this.visibleBlocks) {
        if (b.name === 'air' || b.name === 'cave_air' || b.name === 'void_air') continue;
        seenBlocks.set(`${b.x},${b.y},${b.z}`, { x: b.x, y: b.y, z: b.z, name: b.name });
      }
      const now = Date.now();
      for (const record of this.observed.listEntities(dimension, { inViewOnly: true, limit: 40, now })) {
        seenEntities.set(record.handle, record);
      }
    };
    // One reaction pause for the whole sweep; steps turn continuously.
    await this.humanizer.pause('reaction', ctx);
    this.refresh(true, false);
    collectView();
    for (let i = 1; i < stepCount; i += 1) {
      throwIfInterrupted(ctx);
      const targetYaw = baseYaw + (i * Math.PI * 2) / stepCount;
      await this.humanizer.smoothLook(bot, targetYaw, sweepPitch, ctx, { react: false });
      this.refresh(true, false);
      collectView();
    }
    if (restoreView) {
      throwIfInterrupted(ctx);
      await this.humanizer.smoothLook(bot, baseYaw, basePitch, ctx, { react: false });
      this.refresh(true, false);
      collectView();
    }
    throwIfInterrupted(ctx);
    const blocksSeen = [...seenBlocks.values()];
    const entitiesSeen = [...seenEntities.values()];
    // Coalesce the whole sweep into one SQLite transaction.
    this.observed.upsertBlocks(dimension, blocksSeen, Date.now());
    const outPose = this.pose() ?? pose;
    const built = this.buildLookAroundResult(blocksSeen, entitiesSeen, bot, outPose, stepCount, this.floodTruncated, this.floodVisited);
    const repeat = this.repeatNote('lookAround', built.signature);
    const result = {
      ...built.result,
      restore_view: restoreView,
      ...(repeat.unchanged ? repeat : {}),
    };
    this.lastSweep = {
      key: cacheKey,
      at: Date.now(),
      blocks: blocksSeen,
      entities: entitiesSeen,
      stepCount,
      truncated: this.floodTruncated,
      visited: this.floodVisited,
      signature: built.signature,
    };
    return result;
  }

  blockNamePredicate(query: string): (name: string) => boolean {
    const q = query.trim().toLowerCase().replace(/\s+/g, '_');
    const aliases: Record<string, string[]> = {
      log: ['_log', '_wood', '_stem', '_hyphae'],
      logs: ['_log', '_wood', '_stem', '_hyphae'],
      wood: ['_log', '_wood'],
      ore: ['_ore'],
      ores: ['_ore'],
      planks: ['_planks'],
      leaves: ['_leaves'],
      bed: ['_bed'],
      beds: ['_bed'],
      flower: ['_flower', 'sunflower', 'lilac', 'rose_bush', 'peony', 'dandelion', 'poppy', 'orchid', 'allium', 'tulip', 'daisy', 'cornflower', 'lily_of_the_valley', 'torchflower', 'closed_eyeblossom', 'open_eyeblossom'],
      flowers: ['_flower', 'sunflower', 'lilac', 'rose_bush', 'peony', 'dandelion', 'poppy', 'orchid', 'allium', 'tulip', 'daisy', 'cornflower', 'lily_of_the_valley', 'torchflower', 'closed_eyeblossom', 'open_eyeblossom'],
      chest: ['chest'],
      chests: ['chest'],
      furnace: ['furnace'],
    };
    if (aliases[q]) {
      const suffixes = aliases[q];
      return (name) => suffixes.some((suffix) => (suffix.startsWith('_') ? name.endsWith(suffix) : name === suffix || name.endsWith(`_${suffix}`)));
    }
    return (name) => name === q || name.endsWith(`_${q}`) || name.includes(q);
  }

  private observedBlockOutput(entry: ObservedBlock, feet: Vec3Like, yaw: number): Record<string, unknown> {
    const rel = relativeTo(feet, yaw, { x: entry.x + 0.5, y: entry.y + 0.5, z: entry.z + 0.5 });
    return {
      handle: this.issueBlockHandle(entry.dimension, entry),
      name: entry.name,
      distance: rel.distance,
      direction: rel.direction,
      ...(this.mode !== 'strict' ? { bearing_deg: rel.bearing_deg } : {}),
      up: rel.up,
      confidence: entry.confidence,
      last_seen_ago_s: entry.last_seen_ago_s,
      stale: entry.last_seen_ago_s > STALE_BLOCK_SECONDS,
      ...(this.mode !== 'strict' ? { position: { x: entry.x, y: entry.y, z: entry.z } } : {}),
    };
  }

  scan(name: string, radius?: number, limit = 5): Record<string, unknown> {
    const bot = this.getBot();
    const pose = this.pose();
    if (!bot || !pose || !this.isConnected()) return { ok: false, reason: 'not_connected' };
    const query = name.trim();
    if (!query) return { ok: false, reason: 'invalid_name' };
    const r = radius ?? Math.min(24, this.config.limits.max_scan_radius);
    if (!Number.isFinite(r) || r < 0.5) return { ok: false, reason: 'invalid_radius' };
    if (r > this.config.limits.max_scan_radius) {
      return { ok: false, reason: 'radius_too_large', max_radius: this.config.limits.max_scan_radius };
    }
    const maxResults = Math.max(1, Math.min(80, Number.isFinite(limit) ? Math.floor(limit) : 5));
    const feet = bot.entity.position;
    const found = this.observed.findBlocks(this.dimension(), feet, r, this.blockNamePredicate(query), maxResults);
    const results = found.map((entry) => this.observedBlockOutput(entry, feet, pose.yaw));
    const signature = JSON.stringify(found.map((entry) => [entry.x, entry.y, entry.z, entry.name]));
    const repeat = this.repeatNote(`scan:${this.dimension()}:${query}:${r}:${maxResults}`, signature);
    return {
      ok: true,
      source: 'observed_map',
      query,
      radius: r,
      limit: maxResults,
      count: results.length,
      ...(results.length >= maxResults ? { truncated: true } : {}),
      results,
      ...repeat,
      ...(results.length === 0 ? { note: 'Nothing matching is in the observed map. Look in that direction first; raw chunks are never searched.' } : {}),
    };
  }

  private entityOutput(record: ObservedEntity, feet: Vec3Like, yaw: number, live: boolean): Record<string, unknown> {
    const rel = relativeTo(feet, yaw, record);
    return {
      handle: record.handle,
      name: record.name,
      kind: record.kind,
      ...(record.player_name ? { player_name: record.player_name } : {}),
      distance: rel.distance,
      direction: rel.direction,
      ...(this.mode !== 'strict' ? { bearing_deg: rel.bearing_deg } : {}),
      up: rel.up,
      in_view: live,
      confidence: record.confidence,
      last_seen_ago_s: record.last_seen_ago_s,
      ...(this.mode !== 'strict' ? { position: roundVec(record, 2) } : {}),
    };
  }

  async inspect(target: string | Vec3Like, ctx?: JobContext | null): Promise<Record<string, unknown>> {
    throwIfInterrupted(ctx);
    const bot = this.getBot();
    const pose = this.pose();
    if (!bot || !pose || !this.isConnected()) return { ok: false, reason: 'not_connected' };
    const feet = bot.entity.position;
    const yaw = pose.yaw;

    if (typeof target === 'string') {
      if (target.startsWith('mob_')) {
        const snapshot = this.resolveEntitySnapshot(target, true);
        if (snapshot) return this.entityInspectResult(snapshot, feet, yaw);
        const memoryRecord = this.observed.getEntity(target);
        if (!memoryRecord) return { ok: false, reason: 'unknown_target', target };
        const point = { x: memoryRecord.x, y: memoryRecord.y + 0.9, z: memoryRecord.z };
        if (distance(pose.eye, point) <= this.visCfg.entityViewDistance + 1) {
          await this.turnTowardPoint(bot, point, ctx);
          this.refresh(true);
          const visible = this.resolveEntitySnapshot(target, true);
          if (visible) {
            const freshPose = this.pose();
            return this.entityInspectResult(visible, bot.entity.position, freshPose?.yaw ?? yaw, {
              auto_turned: true,
              note: 'Turned toward the last sighting and refreshed the view.',
            });
          }
        }
        return {
          ok: true,
          found: true,
          target_type: 'entity',
          ...this.entityOutput(memoryRecord, feet, yaw, false),
          note: 'Not in current view. This is the last observed sighting.',
        };
      }
      if (target.startsWith('blk_')) {
        const resolved = this.resolveBlockHandle(target);
        if (!resolved) return { ok: false, reason: 'unknown_target', target };
        return this.inspectBlockWithLook(bot, resolved.position, target, ctx);
      }
      return { ok: false, reason: 'unknown_target', target };
    }

    if (!isFiniteVec(target)) return { ok: false, reason: 'invalid_target' };
    return this.inspectBlockWithLook(bot, target, undefined, ctx);
  }

  private entityInspectResult(snapshot: EntitySnapshot, feet: Vec3Like, yaw: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
    this.observed.upsertEntity({
      handle: snapshot.handle,
      dimension: this.dimension(),
      name: snapshot.record.name,
      kind: snapshot.record.kind,
      x: round1(snapshot.entity.position.x),
      y: round1(snapshot.entity.position.y),
      z: round1(snapshot.entity.position.z),
      last_distance: snapshot.record.last_distance,
      bearing: snapshot.record.bearing,
      player_name: snapshot.record.player_name ?? null,
      seen_at: Date.now(),
    });
    const live = this.observed.getEntity(snapshot.handle) ?? snapshot.record;
    return { ok: true, found: true, target_type: 'entity', ...this.entityOutput(live, feet, yaw, true), ...extra };
  }

  private async inspectBlockWithLook(bot: Bot, rawPos: Vec3Like, knownHandle: string | undefined, ctx?: JobContext | null): Promise<Record<string, unknown>> {
    const first = this.inspectBlock(rawPos, knownHandle);
    if (first.ok === true && first.in_view === true) return first;
    const pos = { x: Math.floor(rawPos.x), y: Math.floor(rawPos.y), z: Math.floor(rawPos.z) };
    const center = { x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 };
    const pose = this.pose();
    if (!pose) return first;
    if (distance(pose.eye, center) > this.visCfg.blockViewDistance + 1) return first;
    await this.turnTowardPoint(bot, center, ctx);
    this.refresh(true);
    const again = this.inspectBlock(pos, knownHandle);
    if (again.ok === true) return { ...again, auto_turned: true };
    return {
      ...again,
      note: 'Turned toward that position, but no block was seen there. It may be out of range, occluded, or air.',
    };
  }

  private inspectBlock(rawPos: Vec3Like, knownHandle?: string): Record<string, unknown> {
    const bot = this.getBot();
    const pose = this.pose();
    if (!bot || !pose || !this.isConnected()) return { ok: false, reason: 'not_connected' };
    const pos = { x: Math.floor(rawPos.x), y: Math.floor(rawPos.y), z: Math.floor(rawPos.z) };
    const now = Date.now();
    const feet = bot.entity.position;
    const yaw = pose.yaw;
    const visibleNow = this.isBlockVisibleNow(pos);
    let observed = this.observed.getBlock(this.dimension(), pos.x, pos.y, pos.z, now);
    if (!observed && visibleNow) {
      const data = this.blockDataAt(pos);
      if (data && data.name !== 'air' && data.name !== 'cave_air' && data.name !== 'void_air') {
        this.observed.updateBlock(this.dimension(), pos, data.name, now);
        observed = this.observed.getBlock(this.dimension(), pos.x, pos.y, pos.z, now);
      }
    }
    if (!observed) {
      return {
        ok: false,
        reason: 'not_observed',
        target_type: 'block',
        message: 'That block is not in the observed map and not in your current view.',
        ...(this.mode !== 'strict' ? { position: pos } : {}),
      };
    }
    const data = this.mcData.blocksByName[observed.name];
    const fallback = data ? null : this.blockDataAt(pos);
    const handle = knownHandle ?? this.issueBlockHandle(this.dimension(), pos);
    const rel = relativeTo(feet, yaw, { x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 });
    return {
      ok: true,
      found: true,
      target_type: 'block',
      handle,
      name: observed.name,
      display_name: data?.displayName ?? fallback?.displayName ?? observed.name,
      diggable: Boolean(data?.diggable ?? fallback?.diggable),
      hardness: data?.hardness ?? fallback?.hardness ?? null,
      requires_tool: Boolean(data?.harvestTools && Object.keys(data.harvestTools).length > 0),
      in_view: visibleNow,
      distance: rel.distance,
      direction: rel.direction,
      up: rel.up,
      confidence: observed.confidence,
      last_seen_ago_s: observed.last_seen_ago_s,
      stale: observed.last_seen_ago_s > STALE_BLOCK_SECONDS,
      ...(this.mode !== 'strict' ? { position: pos } : {}),
    };
  }

  async recall(query: string, limit = 5): Promise<Record<string, unknown>> {
    const q = query.trim().toLowerCase();
    if (!q) return { ok: false, reason: 'empty_query' };
    const pose = this.pose();
    const bot = this.getBot();
    const feet = bot?.entity.position ?? { x: 0, y: 0, z: 0 };
    const yaw = pose?.yaw ?? 0;
    const now = Date.now();
    const connected = Boolean(bot && pose && this.isConnected());
    const maxResults = Math.max(1, Math.min(20, Number.isFinite(limit) ? Math.floor(limit) : 5));

    let blocks: Array<Record<string, unknown>> = [];
    if (connected && bot) {
      const found = this.observed.findBlocks(this.dimension(), feet, this.config.limits.max_scan_radius, this.blockNamePredicate(q), maxResults, now);
      blocks = found.map((entry) => this.observedBlockOutput(entry, feet, yaw));
    }

    const [allWaypoints, allContainers, worldNotes, universalNotes, goals] = await Promise.all([
      this.memory.listWaypoints(),
      this.memory.listContainers(),
      this.memory.listNotes('world', q),
      this.memory.listNotes('universal', q),
      this.memory.listGoals(),
    ]);
    const matches = (text: string): boolean => {
      const haystack = text.toLowerCase();
      if (haystack.includes(q)) return true;
      const tokens = q.split(/\s+/).filter((t) => t.length >= 3);
      return tokens.length > 0 && tokens.every((t) => haystack.includes(t));
    };
    const withPosition = (position: Vec3Like): Record<string, unknown> => {
      const rel = relativeTo(feet, yaw, position);
      return {
        relative: {
          distance: rel.distance,
          direction: rel.direction,
          ...(this.mode !== 'strict' ? { bearing_deg: rel.bearing_deg } : {}),
          up: rel.up,
        },
        ...(this.mode !== 'strict' && connected ? { position: roundVec(position, 1) } : {}),
      };
    };

    const waypoints = allWaypoints
      .filter((wp) => matches(`${wp.name} ${wp.note}`))
      .map((wp) => ({ name: wp.name, note: wp.note, ...withPosition(wp.position) }));
    const containers = allContainers
      .filter((c) => matches(`${c.note} ${c.items.map((i) => i.name).join(' ')}`))
      .map((c) => ({
        key: c.key,
        dimension: c.dimension,
        items: c.items,
        note: c.note,
        updated_at: c.updated_at,
        ...withPosition(c.position),
      }));
    const notes: NoteEntry[] = [...worldNotes, ...universalNotes].filter((n) => matches(`${n.text} ${n.tags.join(' ')}`));
    const matchingGoals: Goal[] = goals.filter((g) => matches(`${g.text} ${g.note} ${g.status}`));

    const parts: string[] = [];
    if (blocks.length > 0) parts.push(`${blocks.length} observed block match(es)`);
    if (waypoints.length > 0) parts.push(`waypoints: ${waypoints.map((w) => w.name).join(', ')}`);
    if (containers.length > 0) parts.push(`${containers.length} container(s)`);
    if (notes.length > 0) parts.push(`${notes.length} note(s)`);
    if (matchingGoals.length > 0) parts.push(`${matchingGoals.length} goal(s)`);
    const signature = JSON.stringify({
      blocks: blocks.map((b) => [b.handle, b.name, b.distance, b.direction, b.up]),
      waypoints: waypoints.map((w) => w.name),
      containers: containers.map((c) => c.key),
      notes: notes.map((n) => n.id),
      goals: matchingGoals.map((g) => g.id),
    });
    const repeat = this.repeatNote(`recall:${q}:${maxResults}`, signature);
    return {
      ok: true,
      source: 'observed_map_and_memory',
      query,
      limit: maxResults,
      blocks,
      waypoints,
      containers,
      notes,
      goals: matchingGoals,
      text: parts.length > 0 ? parts.join('; ') : 'no memory matches',
      ...repeat,
    };
  }

  inventory(): Record<string, unknown> {
    const bot = this.getBot();
    if (!bot || !this.isConnected()) return { ok: false, reason: 'not_connected' };
    const raw = this.rawStatus();
    if (!raw) return { ok: false, reason: 'not_connected' };
    const slots = bot.inventory?.slots ?? [];
    const aggregated = new Map<string, { name: string; count: number; slots: number[] }>();
    let empty = 0;
    for (let slot = 9; slot <= 44; slot += 1) {
      const item = slots[slot] as { name?: string; count?: number } | null | undefined;
      if (!item?.name || !item.count) {
        empty += 1;
        continue;
      }
      const existing = aggregated.get(item.name);
      if (existing) {
        existing.count += item.count;
        existing.slots.push(slot);
      } else {
        aggregated.set(item.name, { name: item.name, count: item.count, slots: [slot] });
      }
    }
    const items = [...aggregated.values()].sort((a, b) => a.name.localeCompare(b.name));
    return {
      ok: true,
      selected_slot: raw.selectedSlot,
      held_item: raw.heldItem,
      hotbar: raw.hotbar,
      armor: raw.armor,
      items,
      empty_slots: empty,
      total_slots: 36,
      total_items: items.reduce((sum, item) => sum + item.count, 0),
    };
  }

  // ---------- Sounds and watcher input ----------

  handleSound(soundName: string, source: Vec3Like, volume: number): void {
    const bot = this.getBot();
    const pose = this.pose();
    if (!bot || !this.isConnected() || !bot.entity?.position || !pose) return;
    const interpreted = interpretSound(soundName, source, { position: bot.entity.position, yaw: pose.yaw }, volume);
    if (!interpreted) return;
    this.events.emit('sound', this.mode === 'strict'
      ? {
          heard: interpreted.heard,
          direction: interpreted.direction,
          proximity: interpreted.proximity,
          text: `heard ${interpreted.heard}, ${interpreted.direction}, ${interpreted.proximity}`,
        }
      : {
          heard: interpreted.heard,
          bearing_deg: interpreted.bearing_deg,
          direction: interpreted.direction,
          proximity: interpreted.proximity,
          text: interpreted.text,
        });
  }

  conditionSnapshot(): {
    connected: boolean;
    health: number;
    food: number;
    freeSlots: number;
    hostileInView: number;
    timeTicks: number;
    inLava: boolean;
    drowning: boolean;
    oxygen: number;
    position: Vec3Like;
    yaw: number;
  } {
    const bot = this.getBot();
    const connected = Boolean(bot && this.isConnected() && bot.entity);
    if (!bot || !connected) {
      return { connected: false, health: 0, food: 0, freeSlots: 0, hostileInView: 0, timeTicks: 0, inLava: false, drowning: false, oxygen: 0, position: { x: 0, y: 0, z: 0 }, yaw: 0 };
    }
    const slots = bot.inventory?.slots ?? [];
    let freeSlots = 0;
    for (let slot = 9; slot <= 44; slot += 1) {
      const item = slots[slot] as { name?: string } | null | undefined;
      if (!item?.name) freeSlots += 1;
    }
    const pos = bot.entity.position;
    const feetBlock = bot.blockAt(new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z)));
    const headBlock = bot.blockAt(new Vec3(Math.floor(pos.x), Math.floor(pos.y + 1.62), Math.floor(pos.z)));
    const inLava = feetBlock?.name === 'lava' || headBlock?.name === 'lava' || Boolean((bot.entity as BotEntity & { isInLava?: boolean }).isInLava);
    const oxygen = Number(bot.oxygenLevel ?? 300);
    const drowning = Boolean((bot.entity as BotEntity & { isInWater?: boolean }).isInWater) && oxygen <= 0;
    const look = fromBotAngles(bot.entity.yaw ?? 0, bot.entity.pitch ?? 0);
    return {
      connected: true,
      health: Number(bot.health ?? 20),
      food: Number(bot.food ?? 20),
      freeSlots,
      hostileInView: this.hostileInView.size,
      timeTicks: Number(bot.time?.timeOfDay ?? 0),
      inLava,
      drowning,
      oxygen,
      position: { x: pos.x, y: pos.y, z: pos.z },
      yaw: look.yaw,
    };
  }

}

function typeLabel(name: string): string {
  return name.replace(/_/g, ' ');
}
