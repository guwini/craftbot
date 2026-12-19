import mineflayer, { type Bot } from 'mineflayer';
import pathfinderPkg from 'mineflayer-pathfinder';
import type { AppConfig } from '../config.js';
import { logger } from '../logger.js';
import type { PerceptionService } from '../perception/service.js';
import { errorMessage } from '../util/errors.js';
import type { EventBus } from './events.js';

const { pathfinder } = pathfinderPkg;

interface PendingConnect {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
}

/**
 * Owns the Mineflayer connection. The raw bot object stays inside trusted
 * runtime code; callers only get connection status and events.
 */
export class BotManager {
  private bot: Bot | null = null;
  private connected = false;
  private connecting = false;
  private refreshTimer: NodeJS.Timeout | null = null;
  private pending: PendingConnect | null = null;
  private spawnedOnce = false;
  private disconnectHook: (() => void) | null = null;

  constructor(
    private readonly config: AppConfig,
    private readonly events: EventBus,
    private readonly perception: PerceptionService,
  ) {}

  setDisconnectHook(fn: (() => void) | null): void {
    this.disconnectHook = fn;
  }

  getBot(): Bot | null {
    return this.bot;
  }

  isConnected(): boolean {
    return Boolean(this.bot && this.connected && this.bot.entity);
  }

  start(): void {
    if (this.refreshTimer) return;
    this.refreshTimer = setInterval(() => {
      if (this.isConnected()) this.perception.refresh(false);
    }, this.config.perception.refresh_ms);
    this.refreshTimer.unref?.();
  }

  stop(): void {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.refreshTimer = null;
  }

  status(): Record<string, unknown> {
    const bot = this.bot;
    return {
      ok: true,
      connected: this.connected && Boolean(bot?.entity),
      connecting: this.connecting,
      username: bot?.username ?? this.config.server.username,
      version: bot?.version ?? this.config.server.version,
      server: `${this.config.server.host}:${this.config.server.port}`,
      note: 'Account-free offline client. Non-op normal client. Server commands are never sent; chat starting with "/" is blocked.',
    };
  }

  private parseKickReason(reason: unknown): string {
    if (typeof reason === 'string') return reason.slice(0, 300);
    try {
      return JSON.stringify(reason).slice(0, 300);
    } catch {
      return 'kicked';
    }
  }

  private wire(bot: Bot): void {
    bot.on('spawn', () => {
      const first = !this.spawnedOnce;
      this.spawnedOnce = true;
      this.connected = true;
      this.connecting = false;
      if (first) {
        this.events.emit('bot_connected', {
          username: bot.username ?? this.config.server.username,
          version: bot.version ?? this.config.server.version,
        });
        const pending = this.pending;
        this.pending = null;
        pending?.resolve({
          ok: true,
          connected: true,
          username: bot.username ?? this.config.server.username,
          version: bot.version ?? this.config.server.version,
        });
      } else {
        this.events.emit('respawn', { username: bot.username ?? this.config.server.username });
      }
      try {
        this.perception.refresh(true);
      } catch (error) {
        logger.debug('Initial perception refresh failed', errorMessage(error));
      }
    });

    bot.on('end', (reason: unknown) => {
      const wasConnected = this.connected || this.connecting;
      this.connected = false;
      this.connecting = false;
      this.spawnedOnce = false;
      const detail = typeof reason === 'string' ? reason : 'connection ended';
      if (this.pending) {
        const pending = this.pending;
        this.pending = null;
        pending.reject(new Error(`Connection ended before spawn: ${detail}`));
      }
      if (wasConnected) {
        this.events.emit('bot_disconnected', { reason: detail });
      }
      try {
        this.disconnectHook?.();
      } catch (error) {
        logger.debug('Disconnect hook failed', errorMessage(error));
      }
      this.bot = null;
    });

    bot.on('kicked', (reason: unknown) => {
      const text = this.parseKickReason(reason);
      logger.warn('Bot was kicked from the server', text);
      this.events.emit('bot_error', { kind: 'kicked', message: text });
    });

    bot.on('error', (error: unknown) => {
      const message = errorMessage(error);
      logger.warn('Mineflayer error', message);
      this.events.emit('bot_error', { kind: 'error', message });
      if (this.pending && !this.connected) {
        const pending = this.pending;
        this.pending = null;
        this.connecting = false;
        pending.reject(new Error(message));
      }
    });

    bot.on('chat', (username: string, message: string) => {
      try {
        if (username === bot.username) return;
        this.events.emit('chat', { username: String(username).slice(0, 32), message: String(message).slice(0, 500) });
      } catch (error) {
        logger.debug('Chat handler failed', errorMessage(error));
      }
    });

    bot.on('whisper', (username: string, message: string) => {
      try {
        if (username === bot.username) return;
        this.events.emit('chat', { username: String(username).slice(0, 32), message: String(message).slice(0, 500), whisper: true });
      } catch (error) {
        logger.debug('Whisper handler failed', errorMessage(error));
      }
    });

    bot.on('entityHurt', (entity: unknown, source: unknown) => {
      try {
        if (entity !== bot.entity) return;
        const health = typeof bot.health === 'number' ? Math.round(bot.health * 10) / 10 : null;
        const sourceObj = source as { name?: unknown; type?: unknown } | null;
        const sourceName = typeof sourceObj?.name === 'string' ? sourceObj.name : typeof sourceObj?.type === 'string' ? sourceObj.type : undefined;
        this.events.emit('damage', {
          ...(health !== null ? { health } : {}),
          ...(sourceName && sourceName !== 'player' ? { source: sourceName } : {}),
        });
      } catch (error) {
        logger.debug('Hurt handler failed', errorMessage(error));
      }
    });

    bot.on('death', () => {
      this.events.emit('death', { note: 'The bot died. Record a lesson, then respawn and recover.' });
    });

    bot.on('playerCollect', (collector: unknown, collected: unknown) => {
      try {
        if (collector !== bot.entity) return;
        let item = 'unknown';
        try {
          const dropped = (collected as { getDroppedItem?: () => { name?: string } | null } | null)?.getDroppedItem?.();
          if (dropped && typeof dropped.name === 'string') item = dropped.name;
        } catch {
          // ignore
        }
        const collectedName = (collected as { name?: unknown } | null)?.name;
        if (item === 'unknown' && typeof collectedName === 'string' && collectedName !== 'item') item = collectedName;
        this.events.emit('item_picked_up', { item });
      } catch (error) {
        logger.debug('Collect handler failed', errorMessage(error));
      }
    });

    bot.on('soundEffectHeard' as never, ((soundName: unknown, position: unknown, volume: unknown) => {
      try {
        const p = position as { x?: number; y?: number; z?: number } | null;
        if (!p || typeof p.x !== 'number' || typeof p.y !== 'number' || typeof p.z !== 'number') return;
        this.perception.handleSound(String(soundName ?? ''), { x: p.x, y: p.y, z: p.z }, Number(volume ?? 1));
      } catch (error) {
        logger.debug('Sound handler failed', errorMessage(error));
      }
    }) as never);

    bot.on('hardcodedSoundEffectHeard' as never, ((soundId: unknown, _category: unknown, position: unknown, volume: unknown) => {
      try {
        const id = Number(soundId);
        const registry = (bot as unknown as { registry?: { sounds?: Record<string, { name?: string }> } }).registry;
        const soundName = registry?.sounds?.[id]?.name;
        const p = position as { x?: number; y?: number; z?: number } | null;
        if (!soundName || !p || typeof p.x !== 'number' || typeof p.y !== 'number' || typeof p.z !== 'number') return;
        this.perception.handleSound(soundName, { x: p.x, y: p.y, z: p.z }, Number(volume ?? 1));
      } catch (error) {
        logger.debug('Hardcoded sound handler failed', errorMessage(error));
      }
    }) as never);
  }

  async connect(): Promise<Record<string, unknown>> {
    if (this.connecting) return { ok: false, reason: 'connect_in_progress' };
    if (this.isConnected()) return { ok: false, reason: 'already_connected', ...this.status() };
    const server = this.config.server;
    this.connecting = true;
    this.spawnedOnce = false;
    try {
      // No account support: always a local offline username. Microsoft auth and
      // profile folders are intentionally not configurable.
      const options: Record<string, unknown> = {
        host: server.host,
        port: server.port,
        username: server.username,
        auth: 'offline',
        version: server.version,
        checkTimeoutInterval: 30000,
      };
      const bot = mineflayer.createBot(options as never) as Bot;
      this.bot = bot;
      try {
        bot.loadPlugin(pathfinder);
      } catch (error) {
        logger.warn('Failed to load pathfinder plugin', errorMessage(error));
      }
      this.wire(bot);

      const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
        this.pending = { resolve, reject };
        const timer = setTimeout(() => {
          if (this.pending) {
            this.pending = null;
            this.connecting = false;
            reject(new Error(`Timed out after 60s waiting for spawn (${server.host}:${server.port})`));
          }
        }, 60000);
        const originalResolve = resolve;
        const originalReject = reject;
        this.pending = {
          resolve: (value) => {
            clearTimeout(timer);
            originalResolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            originalReject(error);
          },
        };
      });
      return result;
    } catch (error) {
      this.connecting = false;
      this.connected = false;
      this.pending = null;
      const message = errorMessage(error);
      logger.warn('Bot connect failed', message);
      this.events.emit('bot_error', { kind: 'connect_failed', message });
      try {
        if (this.bot) this.bot.quit('connect_failed');
      } catch {
        // ignore
      }
      this.bot = null;
      return { ok: false, reason: 'connect_failed', error: message };
    }
  }

  async disconnect(): Promise<Record<string, unknown>> {
    const bot = this.bot;
    if (!bot) return { ok: false, reason: 'not_connected' };
    try {
      bot.quit('disconnected by agent');
    } catch (error) {
      logger.debug('Quit failed', errorMessage(error));
      try {
        (bot as unknown as { end?: (reason?: string) => void }).end?.('disconnect');
      } catch {
        // ignore
      }
    }
    return { ok: true, disconnecting: true, note: 'Disconnect requested; wait for the bot_disconnected event.' };
  }
}
