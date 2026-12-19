import { logger } from '../logger.js';

export type EventType =
  | 'damage'
  | 'hostile_entered_view'
  | 'chat'
  | 'item_picked_up'
  | 'night_falling'
  | 'hunger_low'
  | 'inventory_full'
  | 'health_low'
  | 'in_lava'
  | 'drowning'
  | 'death'
  | 'respawn'
  | 'sound'
  | 'job_finished'
  | 'job_interrupted'
  | 'watcher_triggered'
  | 'watcher_notify'
  | 'skill_auto_rolled_back'
  | 'bot_connected'
  | 'bot_disconnected'
  | 'bot_error'
  | 'container_opened';

export interface CraftEvent {
  seq: number;
  type: EventType | string;
  ts: number;
  data: Record<string, unknown>;
}

export type NotificationSink = (event: CraftEvent) => void | Promise<void>;

interface Waiter {
  resolve: (events: CraftEvent[]) => void;
  timer: NodeJS.Timeout;
  limit: number;
}

/**
 * In-memory event queue. events_wait() long-polls this queue; this is the
 * primary delivery path because many MCP clients drop server notifications.
 * A best-effort notification sink is optional.
 */
export class EventBus {
  private readonly queue: CraftEvent[] = [];
  private readonly waiters: Waiter[] = [];
  private seq = 0;
  private sink: NotificationSink | null = null;
  private dropped = 0;

  constructor(private readonly maxQueue = 500) {}

  setNotificationSink(sink: NotificationSink | null): void {
    this.sink = sink;
  }

  emit(type: EventType | string, data: Record<string, unknown> = {}): CraftEvent {
    const event: CraftEvent = { seq: ++this.seq, type, ts: Date.now(), data };
    this.queue.push(event);
    if (this.queue.length > this.maxQueue) {
      const removeCount = this.queue.length - this.maxQueue;
      this.queue.splice(0, removeCount);
      this.dropped += removeCount;
    }
    this.flushWaiters();
    if (this.sink) {
      try {
        const result = this.sink(event);
        if (result && typeof (result as Promise<void>).catch === 'function') {
          (result as Promise<void>).catch((error) => logger.debug('Notification sink failed', String(error)));
        }
      } catch (error) {
        logger.debug('Notification sink failed', String(error));
      }
    }
    return event;
  }

  peek(limit = 50): CraftEvent[] {
    return this.queue.slice(0, limit);
  }

  drain(limit = 50): CraftEvent[] {
    return this.queue.splice(0, Math.max(1, limit));
  }

  get droppedCount(): number {
    return this.dropped;
  }

  /** Resolve with queued events immediately, or wait up to timeoutMs. */
  wait(timeoutMs: number, limit = 50): Promise<{ events: CraftEvent[]; timed_out: boolean; dropped: number }> {
    if (this.queue.length > 0) {
      return Promise.resolve({ events: this.drain(limit), timed_out: false, dropped: this.dropped });
    }
    if (timeoutMs <= 0) {
      return Promise.resolve({ events: [], timed_out: true, dropped: this.dropped });
    }
    return new Promise((resolve) => {
      const waiter: Waiter = {
        limit,
        resolve: (events) => resolve({ events, timed_out: false, dropped: this.dropped }),
        timer: setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          resolve({ events: [], timed_out: true, dropped: this.dropped });
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  private flushWaiters(): void {
    while (this.waiters.length > 0 && this.queue.length > 0) {
      const waiter = this.waiters.shift() as Waiter;
      clearTimeout(waiter.timer);
      waiter.resolve(this.drain(waiter.limit));
    }
  }

  close(): void {
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve([]);
    }
  }
}
