import type { AgentRole, PerceptionMode } from '../config.js';
import { compassFromYaw, roundVec, type Vec3Like } from '../util/geometry.js';

export interface HotbarSlot {
  slot: number;
  item: string | null;
  count: number;
}

export interface EquipmentView {
  head: string | null;
  chest: string | null;
  legs: string | null;
  feet: string | null;
  offhand: string | null;
}

export interface RawStatus {
  connected: boolean;
  username: string;
  version: string;
  health: number;
  food: number;
  oxygen: number;
  position: Vec3Like;
  yaw: number;
  pitch: number;
  timeTicks: number;
  day: number;
  weather: 'clear' | 'rain' | 'thunder';
  dimension: string;
  biome: string;
  lightLevel: number;
  heldItem: { name: string; count: number } | null;
  selectedSlot: number;
  hotbar: HotbarSlot[];
  armor: EquipmentView;
  onGround: boolean;
  inWater: boolean;
  gameMode: string;
}

export function timePeriod(ticks: number): 'dawn' | 'day' | 'dusk' | 'night' {
  const t = ((ticks % 24000) + 24000) % 24000;
  if (t < 1000) return 'dawn';
  if (t < 12000) return 'day';
  if (t < 13500) return 'dusk';
  if (t < 23000) return 'night';
  return 'dawn';
}

export function lookLabel(pitch: number): 'up' | 'level' | 'down' {
  const deg = (pitch * 180) / Math.PI;
  if (deg < -25) return 'up';
  if (deg > 25) return 'down';
  return 'level';
}

function round(value: number, digits = 2): number {
  const p = 10 ** digits;
  return Math.round(value * p) / p;
}

/**
 * Profile-controlled view of the bot's own status.
 * strict   : no absolute coordinates, biome, light level, or numeric angles.
 * standard : adds coordinates, biome, light level (default).
 * lenient  : also adds numeric yaw/pitch and exact time ticks.
 * Never included in any profile: saturation, mob HP, other inventories.
 */
export function formatStatus(raw: RawStatus, mode: PerceptionMode): Record<string, unknown> {
  if (!raw.connected) {
    return { ok: false, reason: 'not_connected', connected: false };
  }
  const base: Record<string, unknown> = {
    ok: true,
    connected: true,
    username: raw.username,
    version: raw.version,
    health: round(raw.health, 1),
    food: raw.food,
    oxygen: raw.oxygen,
    facing: {
      compass: compassFromYaw(raw.yaw),
      look: lookLabel(raw.pitch),
      ...(mode === 'lenient'
        ? { yaw_deg: round((raw.yaw * 180) / Math.PI, 1), pitch_deg: round((raw.pitch * 180) / Math.PI, 1) }
        : {}),
    },
    time: {
      period: timePeriod(raw.timeTicks),
      day: raw.day,
      ...(mode === 'lenient' ? { ticks: Math.round(raw.timeTicks) } : {}),
    },
    weather: raw.weather,
    dimension: raw.dimension,
    held_item: raw.heldItem,
    selected_slot: raw.selectedSlot,
    hotbar: raw.hotbar,
    armor: raw.armor,
    conditions: {
      on_ground: raw.onGround,
      in_water: raw.inWater,
      game_mode: raw.gameMode,
    },
  };

  if (mode === 'strict') {
    base.position = null;
    base.position_note = 'hidden by strict profile; use look_around handles and relative directions';
    return base;
  }

  base.position = mode === 'lenient' ? roundVec(raw.position, 3) : roundVec(raw.position, 2);
  base.biome = raw.biome;
  base.light_level = raw.lightLevel;
  return base;
}

export function roleAllows(role: AgentRole, toolRole: 'player' | 'curator' | 'all'): boolean {
  return role === 'all' || toolRole === 'all' || role === toolRole;
}

/** Tools available to each role. maintenance/traces are curator-only; game actions player-only. */
export const TOOL_ROLES: Record<string, 'player' | 'curator' | 'all'> = {
  bot_connect: 'player',
  bot_disconnect: 'player',
  bot_status: 'player',
  status: 'player',
  look_around: 'player',
  scan: 'player',
  inspect: 'player',
  recall: 'player',
  inventory: 'player',
  screenshot: 'player',
  move: 'player',
  look: 'player',
  dig: 'player',
  place: 'player',
  use_item: 'player',
  attack: 'player',
  select_hotbar: 'player',
  chat: 'player',
  open_container: 'player',
  window_click: 'player',
  close_container: 'player',
  container_take: 'player',
  container_put: 'player',
  wait: 'player',
  goto: 'player',
  collect_drops: 'player',
  eat: 'player',
  equip_best_tool: 'player',
  craft: 'player',
  pillar_up: 'player',
  smelt: 'player',
  sleep: 'player',
  skills_run: 'player',
  jobs_status: 'player',
  jobs_interrupt: 'player',
  events_wait: 'player',
  watchers_list: 'player',
  watchers_set: 'player',
  skills_list: 'all',
  skills_read: 'all',
  skills_search: 'all',
  skills_history: 'all',
  skills_write: 'all',
  skills_patch: 'all',
  skills_rename: 'all',
  skills_delete: 'all',
  skills_test: 'all',
  skills_commit: 'all',
  skills_discard: 'all',
  skills_rollback: 'all',
  maintenance_report: 'curator',
  traces_recent: 'curator',
  traces_stats: 'curator',
  memory_waypoints: 'all',
  memory_containers: 'all',
  memory_notes: 'all',
  memory_goals: 'all',
};
