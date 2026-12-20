/**
 * The complete Player API surface available to skills. Keep this file inside
 * runtime/ so the sandbox worker can import it under Node's permission model.
 */
export const ACTION_API_METHODS = [
  'move',
  'look',
  'dig',
  'place',
  'useItem',
  'attack',
  'selectHotbar',
  'chat',
  'openContainer',
  'windowClick',
  'closeContainer',
  'takeFromContainer',
  'putToContainer',
  'wait',
  'goto',
  'collectDrops',
  'eat',
  'equipBestTool',
  'craft',
  'pillarUp',
  'smelt',
  'sleep',
] as const;

export const QUERY_API_METHODS = [
  'status',
  'lookAround',
  'scan',
  'inspect',
  'recall',
  'inventory',
] as const;

export const MEMORY_API_METHODS = [
  'memory.getWaypoint',
  'memory.setWaypoint',
  'memory.listContainers',
  'memory.listNotes',
  'memory.addNote',
  'memory.listGoals',
] as const;

export const API_METHODS = [...QUERY_API_METHODS, ...ACTION_API_METHODS, ...MEMORY_API_METHODS] as const;

export type ApiMethod = (typeof API_METHODS)[number];

export const API_METHOD_SET: ReadonlySet<string> = new Set(API_METHODS);

/** Properties on the injected `api` object that are not RPC methods. */
export const API_LOCAL_PROPERTIES = ['result', 'guard', 'memory'] as const;

export function isApiMethod(method: string): method is ApiMethod {
  return API_METHOD_SET.has(method);
}

/** Read-only memory access exposed under api.memory. */
export const MEMORY_METHODS: ReadonlySet<string> = new Set([
  'getWaypoint',
  'setWaypoint',
  'listContainers',
  'listNotes',
  'addNote',
  'listGoals',
]);
