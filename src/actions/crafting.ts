import type { Bot } from 'mineflayer';
import { delay, raceAbort, throwIfInterrupted, withTimeout, type JobContext } from '../runtime/context.js';
import { errorMessage, Interrupt } from '../util/errors.js';

type BotBlock = NonNullable<ReturnType<Bot['blockAt']>>;
type BotWindow = NonNullable<Bot['currentWindow']>;

interface SlotItem {
  name?: string;
  type?: number;
  count?: number;
  metadata?: number | null;
  slot?: number;
}

export interface CraftIngredient {
  id: number;
  metadata?: number | null;
  count?: number;
}

export interface CraftRecipe {
  inShape?: CraftIngredient[][] | null;
  ingredients?: CraftIngredient[] | null;
  result: { id: number; metadata?: number | null; count: number };
  delta: Array<{ id: number; metadata?: number | null; count: number }>;
  requiresTable?: boolean;
}

export interface CraftStepResult {
  ok: boolean;
  reason: string | null;
  detail?: string;
  uncertain?: boolean;
  leftover?: Record<string, number>;
}

const CLICK_TIMEOUT_MS = 4000;
const SYNC_TIMEOUT_MS = 3000;

function windowType(window: BotWindow): string {
  return String((window as unknown as { type?: string; name?: string }).type ?? (window as unknown as { name?: string }).name ?? '');
}

function inventoryStart(window: BotWindow): number {
  const value = Number((window as unknown as { inventoryStart?: number }).inventoryStart);
  if (Number.isFinite(value) && value > 0) return value;
  return Math.max(0, (window.slots ?? []).length - 36);
}

function inventoryEnd(window: BotWindow): number {
  const value = Number((window as unknown as { inventoryEnd?: number }).inventoryEnd);
  if (Number.isFinite(value) && value > 0) return value;
  return Math.min((window.slots ?? []).length, inventoryStart(window) + 36);
}

function slotsOf(window: BotWindow): Array<SlotItem | null> {
  return (window.slots ?? []) as Array<SlotItem | null>;
}

function getSlot(window: BotWindow, slot: number): SlotItem | null {
  return slotsOf(window)[slot] ?? null;
}

function gridItems(window: BotWindow, gridSize: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (let slot = 1; slot <= gridSize; slot += 1) {
    const item = getSlot(window, slot);
    if (item?.name && item.count) out[item.name] = (out[item.name] ?? 0) + item.count;
  }
  return out;
}

/** Ask the server for the full window state and wait for the resync. */
export async function syncBotWindow(bot: Bot, window: BotWindow | null | undefined, ctx?: JobContext | null): Promise<boolean> {
  if (!window) return false;
  const sync = (bot as unknown as { _syncWindow?: (target: BotWindow) => Promise<void> })._syncWindow;
  if (typeof sync !== 'function') return false;
  try {
    await raceAbort(withTimeout(Promise.resolve(sync.call(bot, window)), SYNC_TIMEOUT_MS, 'craft_sync_timeout'), ctx);
    return true;
  } catch (error) {
    if (error instanceof Interrupt) throw error;
    return false;
  }
}

async function clickSlot(
  bot: Bot,
  slot: number,
  button: number,
  mode: number,
  ctx?: JobContext | null,
  timeoutMs = CLICK_TIMEOUT_MS,
): Promise<void> {
  await raceAbort(withTimeout(Promise.resolve(bot.clickWindow(slot, button, mode)), timeoutMs, 'craft_click_timeout'), ctx);
}

/** Open a crafting table and return its window, or null on failure. */
export async function openCraftingTable(bot: Bot, tableBlock: BotBlock, ctx?: JobContext | null): Promise<BotWindow | null> {
  try {
    const window = await raceAbort(withTimeout(Promise.resolve(bot.openBlock(tableBlock)), 5000, 'craft_table_open_timeout'), ctx);
    if (!window || !windowType(window).startsWith('minecraft:crafting')) return null;
    return window;
  } catch (error) {
    if (error instanceof Interrupt) throw error;
    return null;
  }
}

export async function closeBotWindow(bot: Bot, window: BotWindow | null | undefined, ctx?: JobContext | null): Promise<void> {
  if (!window) return;
  try {
    if (bot.currentWindow === window) {
      await raceAbort(withTimeout(Promise.resolve(bot.closeWindow(window)), 2500, 'craft_close_timeout'), ctx);
    }
    await delay(80, ctx);
  } catch (error) {
    if (error instanceof Interrupt) throw error;
  }
}

/** Move anything held on the cursor into the player inventory. */
async function stashCursor(bot: Bot, window: BotWindow, ctx?: JobContext | null): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const cursor = (window as unknown as { selectedItem?: SlotItem | null }).selectedItem;
    if (!cursor?.name || !cursor.count) return;
    const slots = slotsOf(window);
    const start = inventoryStart(window);
    const end = inventoryEnd(window);
    let target = -1;
    for (let slot = start; slot < end; slot += 1) {
      if (!slots[slot]?.name) {
        target = slot;
        break;
      }
    }
    if (target < 0) {
      for (let slot = start; slot < end; slot += 1) {
        const item = slots[slot];
        if (item?.name && item.type === cursor.type && item.metadata === cursor.metadata) {
          target = slot;
          break;
        }
      }
    }
    if (target < 0) return;
    try {
      await clickSlot(bot, target, 0, 0, ctx);
    } catch (error) {
      if (error instanceof Interrupt) throw error;
    }
    const synced = await syncBotWindow(bot, window, ctx);
    if (!synced) return;
  }
}

/**
 * Put leftover crafting-grid items and any cursor stack back into the player
 * inventory. Returns the items that are still stuck in the grid.
 */
export async function clearCraftingGrid(
  bot: Bot,
  window: BotWindow,
  gridSize: number,
  ctx?: JobContext | null,
): Promise<Record<string, number>> {
  await syncBotWindow(bot, window, ctx);
  await stashCursor(bot, window, ctx);
  for (let slot = 1; slot <= gridSize; slot += 1) {
    throwIfInterrupted(ctx);
    const item = getSlot(window, slot);
    if (!item?.name || !item.count) continue;
    try {
      await clickSlot(bot, slot, 0, 1, ctx);
    } catch (error) {
      if (error instanceof Interrupt) throw error;
    }
    await syncBotWindow(bot, window, ctx);
  }
  await syncBotWindow(bot, window, ctx);
  return gridItems(window, gridSize);
}

/**
 * Recover from a failed craft: clear the grid, close any crafting-table window,
 * and resync the player inventory. Returns the items still left in the grid.
 */
export async function recoverCraftingWindow(bot: Bot, ctx?: JobContext | null): Promise<Record<string, number>> {
  const current = bot.currentWindow as BotWindow | null;
  if (current && current !== bot.inventory) {
    const gridSize = windowType(current).startsWith('minecraft:crafting') ? 9 : 4;
    await clearCraftingGrid(bot, current, gridSize, ctx);
    await closeBotWindow(bot, current, ctx);
    await syncBotWindow(bot, bot.inventory, ctx);
    // Closing a crafting table returns any grid items to the player inventory.
    return {};
  }
  return clearCraftingGrid(bot, bot.inventory, 4, ctx);
}

function findSourceSlot(window: BotWindow, id: number, metadata: number | null): number | null {
  const slots = slotsOf(window);
  const start = inventoryStart(window);
  const end = inventoryEnd(window);
  for (let slot = start; slot < end; slot += 1) {
    const item = slots[slot];
    if (!item?.name || !item.count) continue;
    if (item.type !== id) continue;
    if (metadata !== null && item.metadata != null && item.metadata !== metadata) continue;
    return slot;
  }
  return null;
}

function planCells(recipe: CraftRecipe, gridW: number, gridH: number): Array<{ slot: number; id: number; metadata: number | null }> | null {
  const cells: Array<{ slot: number; id: number; metadata: number | null }> = [];
  if (recipe.inShape && recipe.inShape.length > 0) {
    if (recipe.inShape.length > gridH) return null;
    for (let y = 0; y < recipe.inShape.length; y += 1) {
      const row = recipe.inShape[y] ?? [];
      if (row.length > gridW) return null;
      for (let x = 0; x < row.length; x += 1) {
        const ingredient = row[x];
        if (!ingredient || ingredient.id === -1) continue;
        cells.push({ slot: 1 + x + gridW * y, id: ingredient.id, metadata: ingredient.metadata ?? null });
      }
    }
    return cells;
  }
  if (recipe.ingredients && recipe.ingredients.length > 0) {
    if (recipe.ingredients.length > gridW * gridH) return null;
    recipe.ingredients.forEach((ingredient, index) => {
      if (ingredient.id === -1) return;
      cells.push({ slot: 1 + index, id: ingredient.id, metadata: ingredient.metadata ?? null });
    });
    return cells;
  }
  return null;
}

/**
 * Run exactly one craft in an open crafting window (player 2x2 or table 3x3).
 * Every click is bounded by a timeout and the window is resynced before and
 * after, so a slow server cannot leave the client model out of step.
 */
export async function craftOnceInWindow(
  bot: Bot,
  recipe: CraftRecipe,
  window: BotWindow,
  gridW: number,
  gridH: number,
  ctx?: JobContext | null,
): Promise<CraftStepResult> {
  const gridSize = gridW * gridH;
  const cells = planCells(recipe, gridW, gridH);
  if (!cells || cells.length === 0) {
    return { ok: false, reason: 'recipe_too_large', detail: `This recipe does not fit a ${gridW}x${gridH} grid.` };
  }
  const leftover = await clearCraftingGrid(bot, window, gridSize, ctx);
  if (Object.keys(leftover).length > 0) {
    return { ok: false, reason: 'crafting_grid_blocked', leftover, detail: 'The crafting grid still has items in it.' };
  }
  let placementError: string | null = null;
  let cursorSource: number | null = null;
  let cursorId: number | null = null;
  try {
    for (const cell of cells) {
      throwIfInterrupted(ctx);
      if (cursorId !== cell.id) {
        if (cursorSource !== null) {
          await clickSlot(bot, cursorSource, 0, 0, ctx);
          cursorSource = null;
          cursorId = null;
        }
        const source = findSourceSlot(window, cell.id, cell.metadata);
        if (source === null) {
          return { ok: false, reason: 'missing_ingredients' };
        }
        await clickSlot(bot, source, 0, 0, ctx);
        cursorSource = source;
        cursorId = cell.id;
      }
      await clickSlot(bot, cell.slot, 1, 0, ctx);
    }
    if (cursorSource !== null) {
      await clickSlot(bot, cursorSource, 0, 0, ctx);
      cursorSource = null;
      cursorId = null;
    }
  } catch (error) {
    if (error instanceof Interrupt) throw error;
    placementError = errorMessage(error);
  }
  await syncBotWindow(bot, window, ctx);
  await stashCursor(bot, window, ctx);
  const resultItem = getSlot(window, 0);
  if (!resultItem || resultItem.type !== recipe.result.id || !resultItem.count) {
    if (placementError) {
      return {
        ok: false,
        reason: /timeout|timed out/i.test(placementError) ? 'craft_timeout' : 'craft_click_failed',
        detail: placementError,
        leftover: gridItems(window, gridSize),
      };
    }
    return {
      ok: false,
      reason: 'ingredient_placement_failed',
      detail: `The result slot shows ${resultItem?.name ?? 'nothing'}.`,
      leftover: gridItems(window, gridSize),
    };
  }
  let resultError: string | null = null;
  try {
    // Shift-click the result slot. With exactly one craft in the grid this
    // consumes the ingredients once and moves the output to the inventory.
    await clickSlot(bot, 0, 0, 1, ctx);
  } catch (error) {
    if (error instanceof Interrupt) throw error;
    resultError = errorMessage(error);
  }
  const synced = await syncBotWindow(bot, window, ctx);
  const after = getSlot(window, 0);
  const stillHasResult = Boolean(after && after.type === recipe.result.id && after.count);
  if (stillHasResult) {
    if (resultError && !synced) {
      return { ok: false, reason: 'craft_timeout', detail: resultError, leftover: gridItems(window, gridSize) };
    }
    return {
      ok: false,
      reason: resultError ? 'craft_timeout' : 'craft_not_consumed',
      ...(resultError ? { detail: resultError } : {}),
      leftover: gridItems(window, gridSize),
    };
  }
  return {
    ok: true,
    reason: null,
    ...(resultError ? { uncertain: true, detail: resultError } : {}),
    ...(synced ? {} : { uncertain: true }),
  };
}
