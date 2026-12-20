/**
 * Sandbox worker process. Node is started with --experimental-permission
 * (no fs writes, no child processes, no worker threads) and
 * --experimental-vm-modules. Untrusted code runs in a null-prototype vm
 * context; host objects never cross into the context. API calls cross a
 * JSON-only bridge to this worker, which forwards them to the parent over IPC.
 */
import vm from 'node:vm';
import { API_METHODS, API_METHOD_SET } from './apiSurface.js';

interface WireMessage {
  type: string;
  [key: string]: unknown;
}

interface RunMessage extends WireMessage {
  type: 'run';
  mode: 'skill' | 'test';
  modules: Record<string, string>;
  entry: string;
  skillEntry?: string;
  resolutions?: Record<string, string>;
  params?: unknown;
  maxSteps?: number;
}

const SourceTextModule = (vm as unknown as { SourceTextModule: new (code: string, options: Record<string, unknown>) => any }).SourceTextModule;
const pendingApi = new Map<number, { ok: (json: string) => void; err: (json: string) => void }>();
let callSeq = 0;
let stepCount = 0;
let maxSteps = 400;
let currentSetInterrupt: ((json: string) => void) | null = null;
let currentCoverage: (() => string[]) | null = null;

function post(message: WireMessage): void {
  if (typeof process.send === 'function') process.send(message);
}

function readCoverage(): string[] {
  try {
    return currentCoverage ? currentCoverage() : [];
  } catch {
    return [];
  }
}

function makeSkillBootstrap(): string {
  const methodNames = [...API_METHODS];
  return `(() => {
  'use strict';
  const coverage = new Set();
  globalThis.__cov = (id) => { coverage.add(String(id)); };
  globalThis.__getCoverage = () => JSON.stringify([...coverage]);
  let localInterrupt = null;
  globalThis.__setInterrupt = (json) => {
    try { localInterrupt = JSON.parse(json); } catch (e) { localInterrupt = { reason: 'interrupted', message: 'Job interrupted', source: 'job' }; }
  };
  globalThis.__parseJson = (s) => JSON.parse(s);

  const parse = (s) => JSON.parse(s);
  const makeInterrupt = (payload) => {
    const err = new Error(payload && payload.message ? payload.message : 'Job interrupted');
    err.name = 'Interrupt';
    err.code = 'interrupted';
    err.reason = payload && payload.reason ? payload.reason : 'interrupted';
    if (payload && payload.source) err.source = payload.source;
    if (payload && payload.watcher) err.watcher = payload.watcher;
    if (payload && payload.job_id) err.job_id = payload.job_id;
    return err;
  };
  const rpc = (method, args) => {
    if (localInterrupt) throw makeInterrupt(localInterrupt);
    return new Promise((resolve, reject) => {
      const onOk = (json) => { try { resolve(parse(json)); } catch (e) { reject(e); } };
      const onErr = (json) => {
        try {
          const err = parse(json);
          if (err && err.code === 'interrupted') {
            localInterrupt = err.payload || { reason: err.reason || 'interrupted', message: err.message || 'Job interrupted', source: 'job' };
            reject(makeInterrupt(localInterrupt));
          } else {
            const e = new Error((err && err.message) || 'API error');
            e.code = (err && err.code) || 'api_error';
            if (err && err.reason) e.reason = err.reason;
            reject(e);
          }
        } catch (e) { reject(e); }
      };
      try {
        __hostBridge('call', method, JSON.stringify(args === undefined ? {} : args), onOk, onErr);
      } catch (e) {
        reject(e);
      }
    });
  };
  const asArgs = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});

  const api = Object.create(null);
  api.status = () => rpc('status', {});
  api.lookAround = (options) => rpc('lookAround', asArgs(options));
  api.scan = (name, radius, limit) => rpc('scan', { name: String(name ?? ''), ...(radius !== undefined ? { radius } : {}), ...(limit !== undefined ? { limit } : {}) });
  api.inspect = (target) => rpc('inspect', { target });
  api.recall = (query, limit) => rpc('recall', { query: String(query ?? ''), ...(limit !== undefined ? { limit } : {}) });
  api.inventory = () => rpc('inventory', {});
  api.move = (options) => rpc('move', asArgs(options));
  api.look = (options) => rpc('look', asArgs(options));
  api.dig = (target, options) => {
    if (target && typeof target === 'object' && !Array.isArray(target) && ('target' in target || 'collect' in target)) return rpc('dig', asArgs(target));
    return rpc('dig', { target, ...(options && typeof options === 'object' && !Array.isArray(options) ? asArgs(options) : {}) });
  };
  api.place = (target, face) => {
    if (target && typeof target === 'object' && !Array.isArray(target) && 'target' in target) return rpc('place', asArgs(target));
    if (face && typeof face === 'object' && !Array.isArray(face)) return rpc('place', { target, ...asArgs(face) });
    return rpc('place', { target, ...(face !== undefined && face !== null ? { face } : {}) });
  };
  api.useItem = (options) => rpc('useItem', asArgs(options));
  api.attack = (handle) => rpc('attack', { handle: String(handle ?? '') });
  api.selectHotbar = (slot) => rpc('selectHotbar', { slot });
  api.chat = (message) => rpc('chat', { message: String(message ?? '') });
  api.openContainer = (target) => rpc('openContainer', { target });
  api.windowClick = (slot, button, mode) => {
    if (slot && typeof slot === 'object') return rpc('windowClick', asArgs(slot));
    return rpc('windowClick', { slot, button: button === undefined ? 0 : button, mode: mode === undefined ? 0 : mode });
  };
  api.closeContainer = () => rpc('closeContainer', {});
  api.takeFromContainer = (options) => rpc('takeFromContainer', typeof options === 'string' ? { item: options } : asArgs(options));
  api.putToContainer = (options) => rpc('putToContainer', typeof options === 'string' ? { item: options } : asArgs(options));
  api.wait = (ms) => rpc('wait', { ms });
  api.goto = (target, range) => rpc('goto', { target, ...(range !== undefined ? { range } : {}) });
  api.collectDrops = (options) => rpc('collectDrops', asArgs(options));
  api.eat = (arg) => {
    if (typeof arg === 'string') return rpc('eat', { item: arg });
    return rpc('eat', asArgs(arg));
  };
  api.equipBestTool = (arg) => {
    if (typeof arg === 'string') return rpc('equipBestTool', { block: arg });
    return rpc('equipBestTool', asArgs(arg));
  };
  api.craft = (item, count) => {
    if (item && typeof item === 'object') return rpc('craft', asArgs(item));
    return rpc('craft', { item: String(item ?? ''), ...(count !== undefined ? { count } : {}) });
  };
  api.smelt = (item, count, fuel) => {
    if (item && typeof item === 'object') return rpc('smelt', asArgs(item));
    return rpc('smelt', { item: String(item ?? ''), ...(count !== undefined ? { count } : {}), ...(fuel !== undefined ? { fuel } : {}) });
  };
  api.sleep = (target) => rpc('sleep', target === undefined ? {} : { target });

  const result = Object.create(null);
  result.ok = (data) => {
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      const copy = {};
      for (const key of Object.keys(data)) copy[key] = data[key];
      copy.ok = true;
      return copy;
    }
    return data === undefined ? { ok: true } : { ok: true, data };
  };
  result.fail = (reason, options) => {
    const copy = {};
    if (options && typeof options === 'object') for (const key of Object.keys(options)) copy[key] = options[key];
    copy.ok = false;
    copy.reason = String(reason === undefined || reason === null ? 'failed' : reason);
    return copy;
  };
  const guard = Object.create(null);
  guard.check = () => { if (localInterrupt) throw makeInterrupt(localInterrupt); };
  api.result = result;
  api.guard = guard;

  const memory = Object.create(null);
  memory.getWaypoint = (name) => rpc('memory.getWaypoint', { name: String(name ?? '') });
  memory.setWaypoint = (name, note) => rpc('memory.setWaypoint', { name: String(name ?? ''), ...(note !== undefined ? { note: String(note) } : {}) });
  memory.listContainers = () => rpc('memory.listContainers', {});
  memory.listNotes = (scope, query) => rpc('memory.listNotes', { scope: scope === 'universal' ? 'universal' : 'world', ...(query !== undefined ? { query: String(query) } : {}) });
  memory.addNote = (scope, text, tags) => rpc('memory.addNote', { scope: scope === 'universal' ? 'universal' : 'world', text: String(text ?? ''), ...(Array.isArray(tags) ? { tags } : {}) });
  memory.listGoals = () => rpc('memory.listGoals', {});
  api.memory = memory;

  globalThis.__craftbotApi = api;
  globalThis.__methodNames = ${JSON.stringify(methodNames)};
})();`;
}

function makeTestBootstrap(): string {
  return `(() => {
  'use strict';
  const coverage = new Set();
  globalThis.__cov = (id) => { coverage.add(String(id)); };
  globalThis.__getCoverage = () => JSON.stringify([...coverage]);
  globalThis.__parseJson = (s) => JSON.parse(s);
  const syncCall = (method, args) => JSON.parse(__hostBridge('testcall', method, JSON.stringify(args === undefined ? {} : args)));
  const asArgs = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});
  const api = Object.create(null);
  api.status = () => Promise.resolve(syncCall('status', {}));
  api.lookAround = (options) => Promise.resolve(syncCall('lookAround', asArgs(options)));
  api.scan = (name, radius, limit) => Promise.resolve(syncCall('scan', { name: String(name ?? ''), ...(radius !== undefined ? { radius } : {}), ...(limit !== undefined ? { limit } : {}) }));
  api.inspect = (target) => Promise.resolve(syncCall('inspect', { target }));
  api.recall = (query, limit) => Promise.resolve(syncCall('recall', { query: String(query ?? ''), ...(limit !== undefined ? { limit } : {}) }));
  api.inventory = () => Promise.resolve(syncCall('inventory', {}));
  api.move = (options) => Promise.resolve(syncCall('move', asArgs(options)));
  api.look = (options) => Promise.resolve(syncCall('look', asArgs(options)));
  api.dig = (target, options) => {
    if (target && typeof target === 'object' && !Array.isArray(target) && ('target' in target || 'collect' in target)) return Promise.resolve(syncCall('dig', asArgs(target)));
    return Promise.resolve(syncCall('dig', { target, ...(options && typeof options === 'object' && !Array.isArray(options) ? asArgs(options) : {}) }));
  };
  api.place = (target, face) => {
    if (target && typeof target === 'object' && !Array.isArray(target) && 'target' in target) return Promise.resolve(syncCall('place', asArgs(target)));
    if (face && typeof face === 'object' && !Array.isArray(face)) return Promise.resolve(syncCall('place', { target, ...asArgs(face) }));
    return Promise.resolve(syncCall('place', { target, ...(face !== undefined && face !== null ? { face } : {}) }));
  };
  api.useItem = (options) => Promise.resolve(syncCall('useItem', asArgs(options)));
  api.attack = (handle) => Promise.resolve(syncCall('attack', { handle: String(handle ?? '') }));
  api.selectHotbar = (slot) => Promise.resolve(syncCall('selectHotbar', { slot }));
  api.chat = (message) => Promise.resolve(syncCall('chat', { message: String(message ?? '') }));
  api.openContainer = (target) => Promise.resolve(syncCall('openContainer', { target }));
  api.windowClick = (slot, button, mode) => {
    if (slot && typeof slot === 'object') return Promise.resolve(syncCall('windowClick', asArgs(slot)));
    return Promise.resolve(syncCall('windowClick', { slot, button: button === undefined ? 0 : button, mode: mode === undefined ? 0 : mode }));
  };
  api.closeContainer = () => Promise.resolve(syncCall('closeContainer', {}));
  api.takeFromContainer = (options) => Promise.resolve(syncCall('takeFromContainer', typeof options === 'string' ? { item: options } : asArgs(options)));
  api.putToContainer = (options) => Promise.resolve(syncCall('putToContainer', typeof options === 'string' ? { item: options } : asArgs(options)));
  api.wait = (ms) => Promise.resolve(syncCall('wait', { ms }));
  api.goto = (target, range) => Promise.resolve(syncCall('goto', { target, ...(range !== undefined ? { range } : {}) }));
  api.collectDrops = (options) => Promise.resolve(syncCall('collectDrops', asArgs(options)));
  api.eat = (arg) => (typeof arg === 'string' ? Promise.resolve(syncCall('eat', { item: arg })) : Promise.resolve(syncCall('eat', asArgs(arg))));
  api.equipBestTool = (arg) => (typeof arg === 'string' ? Promise.resolve(syncCall('equipBestTool', { block: arg })) : Promise.resolve(syncCall('equipBestTool', asArgs(arg))));
  api.craft = (item, count) => (item && typeof item === 'object' ? Promise.resolve(syncCall('craft', asArgs(item))) : Promise.resolve(syncCall('craft', { item: String(item ?? ''), ...(count !== undefined ? { count } : {}) })));
  api.smelt = (item, count, fuel) => (item && typeof item === 'object' ? Promise.resolve(syncCall('smelt', asArgs(item))) : Promise.resolve(syncCall('smelt', { item: String(item ?? ''), ...(count !== undefined ? { count } : {}), ...(fuel !== undefined ? { fuel } : {}) })));
  api.sleep = (target) => Promise.resolve(syncCall('sleep', target === undefined ? {} : { target }));

  const result = Object.create(null);
  result.ok = (data) => {
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      const copy = {};
      for (const key of Object.keys(data)) copy[key] = data[key];
      copy.ok = true;
      return copy;
    }
    return data === undefined ? { ok: true } : { ok: true, data };
  };
  result.fail = (reason, options) => {
    const copy = {};
    if (options && typeof options === 'object') for (const key of Object.keys(options)) copy[key] = options[key];
    copy.ok = false;
    copy.reason = String(reason === undefined || reason === null ? 'failed' : reason);
    return copy;
  };
  const guard = Object.create(null);
  guard.check = () => {};
  api.result = result;
  api.guard = guard;

  const memory = Object.create(null);
  memory.getWaypoint = (name) => Promise.resolve(syncCall('memory.getWaypoint', { name: String(name ?? '') }));
  memory.setWaypoint = (name, note) => Promise.resolve(syncCall('memory.setWaypoint', { name: String(name ?? ''), ...(note !== undefined ? { note: String(note) } : {}) }));
  memory.listContainers = () => Promise.resolve(syncCall('memory.listContainers', {}));
  memory.listNotes = (scope, query) => Promise.resolve(syncCall('memory.listNotes', { scope: scope === 'universal' ? 'universal' : 'world', ...(query !== undefined ? { query: String(query) } : {}) }));
  memory.addNote = (scope, text, tags) => Promise.resolve(syncCall('memory.addNote', { scope: scope === 'universal' ? 'universal' : 'world', text: String(text ?? ''), ...(Array.isArray(tags) ? { tags } : {}) }));
  memory.listGoals = () => Promise.resolve(syncCall('memory.listGoals', {}));
  api.memory = memory;

  const mock = Object.create(null);
  mock.setResponse = (method, response) => { __hostBridge('testmock', 'setResponse', JSON.stringify({ method: String(method ?? ''), response: response === undefined ? null : response })); };
  mock.reset = () => { __hostBridge('testmock', 'reset', '{}'); };
  mock.calls = () => JSON.parse(__hostBridge('testmock', 'calls', '{}'));
  api.mock = mock;

  const expectFn = (condition, message) => { if (!condition) throw new Error('Assertion failed: ' + (message || 'condition is false')); };
  expectFn.equal = (actual, expected, message) => {
    const a = JSON.stringify(actual); const b = JSON.stringify(expected);
    if (a !== b) throw new Error('Assertion failed: ' + (message || 'values differ') + ' (got ' + a + ', expected ' + b + ')');
  };
  expectFn.ok = (res, message) => { if (!res || res.ok !== true) throw new Error('Assertion failed: ' + (message || 'expected ok result') + ' (got ' + JSON.stringify(res) + ')'); };
  expectFn.fail = (res, reason, message) => {
    if (!res || res.ok !== false) throw new Error('Assertion failed: ' + (message || 'expected failure result') + ' (got ' + JSON.stringify(res) + ')');
    if (reason !== undefined && reason !== null && res.reason !== reason) throw new Error('Assertion failed: ' + (message || 'wrong failure reason') + ' (got ' + res.reason + ', expected ' + reason + ')');
  };
  expectFn.called = (method, message) => {
    const calls = JSON.parse(__hostBridge('testmock', 'calls', '{}'));
    if (!calls.some((c) => c.method === method)) throw new Error('Assertion failed: ' + (message || ('expected ' + method + ' to be called')));
  };
  expectFn.notCalled = (method, message) => {
    const calls = JSON.parse(__hostBridge('testmock', 'calls', '{}'));
    if (calls.some((c) => c.method === method)) throw new Error('Assertion failed: ' + (message || ('expected ' + method + ' not to be called')));
  };
  expectFn.calledWith = (method, partialArgs, message) => {
    const calls = JSON.parse(__hostBridge('testmock', 'calls', '{}')).filter((c) => c.method === method);
    const ok = calls.some((c) => Object.keys(partialArgs || {}).every((k) => JSON.stringify(c.args[k]) === JSON.stringify(partialArgs[k])));
    if (!ok) throw new Error('Assertion failed: ' + (message || ('expected ' + method + ' called with matching args')));
  };

  globalThis.__craftbotApi = api;
  globalThis.__craftbotExpect = expectFn;
  globalThis.__makeRun = (skillFn) => async (params) => skillFn(api, params === undefined ? {} : params);
  globalThis.__makeTestArgs = (runFn) => ({ api, expect: expectFn, run: runFn });
})();`;
}

function makeHostBridge(): (op: string, a?: unknown, b?: unknown, c?: unknown, d?: unknown) => unknown {
  const bridge = (op: string, a?: unknown, b?: unknown, c?: unknown, d?: unknown): unknown => {
    const argA = typeof a === 'string' ? a : '';
    const argB = typeof b === 'string' ? b : '';
    if (op === 'call') {
      const method = argA;
      if (!API_METHOD_SET.has(method)) {
        if (typeof d === 'function') (d as (s: string) => void)(JSON.stringify({ code: 'api_error', message: `Method not allowed: ${method}` }));
        return undefined;
      }
      stepCount += 1;
      if (stepCount > maxSteps) {
        if (typeof d === 'function') (d as (s: string) => void)(JSON.stringify({ code: 'step_limit', message: `Step limit exceeded (${maxSteps} API calls)` }));
        stepCount = maxSteps; // avoid duplicate step_limit JSON overflow? no-op
        return undefined;
      }
      const callId = ++callSeq;
      if (typeof c === 'function' && typeof d === 'function') {
        pendingApi.set(callId, { ok: c as (s: string) => void, err: d as (s: string) => void });
      }
      let parsedArgs: unknown = {};
      try { parsedArgs = JSON.parse(argB || '{}'); } catch { parsedArgs = {}; }
      post({ type: 'api', callId, method, args: parsedArgs });
      return undefined;
    }
    if (op === 'testcall') {
      const method = argA;
      return dispatchMock(method, argB ? JSON.parse(argB) : {});
    }
    if (op === 'testmock') {
      if (argA === 'setResponse') {
        const payload = JSON.parse(argB) as { method: string; response: unknown };
        if (API_METHOD_SET.has(payload.method)) mockResponses.set(payload.method, payload.response);
        return undefined;
      }
      if (argA === 'reset') {
        mockCalls.length = 0;
        mockResponses.clear();
        return undefined;
      }
      if (argA === 'calls') return JSON.stringify(mockCalls);
      return undefined;
    }
    throw new Error('Unknown bridge operation');
  };
  Object.setPrototypeOf(bridge, null);
  return bridge;
}

// ---------- Test-mode host-side mock API ----------

const mockCalls: Array<{ method: string; args: Record<string, unknown> }> = [];
const mockResponses = new Map<string, unknown>();

function defaultMockResponse(method: string, args: Record<string, unknown>): unknown {
  switch (method) {
    case 'status': return { ok: true, connected: true, health: 20, food: 20 };
    case 'lookAround': return { ok: true, summary: 'nothing notable in view', blocks: [], entities: [] };
    case 'scan': return { ok: true, count: 0, results: [] };
    case 'inspect': return { ok: false, reason: 'not_observed' };
    case 'recall': return { ok: true, blocks: [], waypoints: [], containers: [], notes: [], goals: [] };
    case 'inventory': return { ok: true, items: [], empty_slots: 36, total_slots: 36, held_item: null };
    case 'memory.getWaypoint': return { ok: false, reason: 'waypoint_not_found' };
    case 'memory.setWaypoint': return { ok: true, waypoint: { name: args.name ?? 'waypoint' } };
    case 'memory.listContainers': return { ok: true, containers: [] };
    case 'memory.listNotes': return { ok: true, notes: [] };
    case 'memory.addNote': return { ok: true, note: { id: 'n_mock', text: args.text ?? '' } };
    case 'memory.listGoals': return { ok: true, goals: [], top: null };
    default: return { ok: true, reason: null, state_delta: {} };
  }
}

function dispatchMock(method: string, args: Record<string, unknown>): string {
  if (!API_METHOD_SET.has(method)) return JSON.stringify({ ok: false, reason: 'method_not_allowed' });
  mockCalls.push({ method, args });
  const response = mockResponses.has(method) ? mockResponses.get(method) : defaultMockResponse(method, args);
  try {
    return JSON.stringify(response === undefined ? null : response);
  } catch {
    return JSON.stringify({ ok: false, reason: 'mock_response_not_serializable' });
  }
}

// ---------- Worker runtime ----------

let activeRun = false;

async function handleRun(msg: RunMessage): Promise<void> {
  if (activeRun) return;
  activeRun = true;
  stepCount = 0;
  maxSteps = typeof msg.maxSteps === 'number' && msg.maxSteps > 0 ? Math.floor(msg.maxSteps) : 400;
  const modules = msg.modules ?? {};
  const resolutions = msg.resolutions ?? {};
  const mode = msg.mode;
  const cache = new Map<string, any>();

  try {
    const sandbox = Object.create(null);
    const bridge = makeHostBridge();
    sandbox.__hostBridge = bridge;
    const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
    const bootstrap = mode === 'test' ? makeTestBootstrap() : makeSkillBootstrap();
    new vm.Script(bootstrap, { filename: 'craftbot-bootstrap.js' }).runInContext(context, { timeout: 1000 });

    const loadModule = (id: string): any => {
      if (cache.has(id)) return cache.get(id);
      const source = modules[id];
      if (typeof source !== 'string') throw new Error(`module_not_found: ${id}`);
      const mod = new SourceTextModule(source, {
        identifier: id,
        context,
        initializeImportMeta(meta: { url?: string; [key: string]: unknown }) {
          meta.url = `craftbot:///${id}`;
        },
        importModuleDynamically: () => {
          throw new Error('dynamic import is disabled in the sandbox');
        },
      });
      cache.set(id, mod);
      return mod;
    };

    const resolveSpecifier = (specifier: string, referencingModule: { identifier?: string }): string => {
      if (Object.prototype.hasOwnProperty.call(resolutions, specifier)) return resolutions[specifier];
      const builtinId = `builtin/${specifier}`;
      if (Object.prototype.hasOwnProperty.call(modules, builtinId)) return builtinId;
      const libraryId = `library/${specifier}`;
      if (Object.prototype.hasOwnProperty.call(modules, libraryId)) return libraryId;
      throw new Error(`module_not_found: ${specifier} (imported by ${referencingModule.identifier ?? 'unknown'})`);
    };

    const linker = async (specifier: string, referencingModule: { identifier?: string }): Promise<any> => {
      return loadModule(resolveSpecifier(specifier, referencingModule));
    };

    const entry = loadModule(msg.entry);
    await entry.link(linker);
    await entry.evaluate();
    const entryFn = entry.namespace?.default;
    if (typeof entryFn !== 'function') throw new Error('Entry module has no default export function');

    const getCoverage = (): string[] => {
      return readCoverage();
    };
    currentCoverage = () => {
      try {
        const fn = (context as Record<string, unknown>).__getCoverage;
        if (typeof fn === 'function') {
          const json = (fn as () => string)();
          const parsed = JSON.parse(json) as unknown;
          return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
        }
      } catch {
        // ignore coverage failures
      }
      return [];
    };

    if (mode === 'test') {
      const skillEntryId = msg.skillEntry ?? '';
      const skillMod = loadModule(skillEntryId);
      await skillMod.link(linker);
      await skillMod.evaluate();
      const skillFn = skillMod.namespace?.default;
      if (typeof skillFn !== 'function') throw new Error('Skill module has no default export function');
      const makeRun = (context as Record<string, unknown>).__makeRun as (fn: unknown) => (params: unknown) => Promise<unknown>;
      const makeTestArgs = (context as Record<string, unknown>).__makeTestArgs as (runFn: unknown) => unknown;
      const runFn = makeRun(skillFn);
      const testArgs = makeTestArgs(runFn);
      const result = await entryFn(testArgs);
      post({
        type: 'done', ok: true, result: result === undefined ? { ok: true } : result,
        coverage: getCoverage(),
      });
      return;
    }

    const parseJson = (context as Record<string, unknown>).__parseJson as (s: string) => unknown;
    const vmParams = parseJson(JSON.stringify(msg.params === undefined ? {} : msg.params));
    const apiObj = (context as Record<string, unknown>).__craftbotApi;
    currentSetInterrupt = (context as Record<string, unknown>).__setInterrupt as (json: string) => void;
    const result = await entryFn(apiObj, vmParams);
    const safeResult = result === undefined ? { ok: true } : result;
    post({ type: 'done', ok: true, result: safeResult, coverage: getCoverage() });
  } catch (error) {
    const err = error as Error & { code?: string; reason?: string; payload?: unknown; name?: string };
    const isInterrupt = err?.name === 'Interrupt' || err?.code === 'interrupted';
    const coverage = readCoverage();
    if (isInterrupt) {
      const payload = (err as { payload?: unknown }).payload ?? {
        reason: err.reason ?? 'interrupted',
        message: err.message ?? 'Job interrupted',
        source: 'job',
      };
      post({ type: 'done', ok: false, interrupted: true, status: 'interrupted', reason: 'interrupted', error: err.message ?? 'Job interrupted', interrupt: payload, coverage });
    } else if (err?.code === 'step_limit') {
      post({ type: 'done', ok: false, status: 'step_limit', reason: 'step_limit', error: err.message ?? 'Step limit exceeded', coverage });
    } else {
      post({ type: 'done', ok: false, status: 'sandbox_error', reason: 'sandbox_error', error: `${err?.name ?? 'Error'}: ${err?.message ?? String(error)}`, coverage });
    }
  }
}

process.on('message', (raw: unknown) => {
  const msg = raw as WireMessage;
  if (!msg || typeof msg.type !== 'string') return;
  if (msg.type === 'run') {
    void handleRun(msg as RunMessage);
    return;
  }
  if (msg.type === 'api_result' || msg.type === 'api_error') {
    const callId = Number(msg.callId);
    const pending = pendingApi.get(callId);
    if (!pending) return;
    pendingApi.delete(callId);
    try {
      if (msg.type === 'api_result') pending.ok(JSON.stringify(msg.value === undefined ? null : msg.value));
      else pending.err(JSON.stringify(msg.error ?? { code: 'api_error', message: 'API call failed' }));
    } catch {
      // callback threw inside vm; ignore
    }
    return;
  }
  if (msg.type === 'interrupt') {
    try {
      if (currentSetInterrupt) currentSetInterrupt(JSON.stringify(msg.payload ?? { reason: 'interrupted', message: 'Job interrupted', source: 'job' }));
    } catch {
      // ignore
    }
  }
});

if (typeof SourceTextModule !== 'function') {
  post({ type: 'fatal', error: 'vm.SourceTextModule is unavailable; start Node with --experimental-vm-modules' });
  process.exit(1);
} else {
  post({ type: 'ready' });
}
