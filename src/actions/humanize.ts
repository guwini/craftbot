import type { Bot } from 'mineflayer';
import type { AppConfig } from '../config.js';
import { delay, throwIfInterrupted, type JobContext } from '../runtime/context.js';
import { normalizeAngleDeg } from '../util/geometry.js';

export type DelayKind = 'reaction' | 'action' | 'container' | 'none';

/**
 * Human-like pacing: reaction delays and smooth turning at bounded angular
 * speed. Set humanize.enabled=false for private servers or fast tests.
 */
export class Humanizer {
  constructor(private readonly config: AppConfig['humanize']) {}

  get enabled(): boolean {
    return this.config.enabled;
  }

  async pause(kind: DelayKind, ctx?: JobContext | null): Promise<void> {
    throwIfInterrupted(ctx);
    if (!this.config.enabled) return;
    const ms = kind === 'reaction'
      ? this.config.reaction_delay_ms
      : kind === 'container'
        ? this.config.container_delay_ms
        : kind === 'action'
          ? this.config.action_delay_ms
          : 0;
    if (ms > 0) await delay(ms, ctx);
  }

  /** Turn to absolute yaw/pitch (radians) with limited angular speed. */
  async smoothLook(bot: Bot, targetYaw: number, targetPitch: number, ctx?: JobContext | null): Promise<void> {
    throwIfInterrupted(ctx);
    const clampedPitch = Math.max(-Math.PI * 0.497, Math.min(Math.PI * 0.497, targetPitch));
    if (!this.config.enabled) {
      await bot.look(targetYaw, clampedPitch, true);
      return;
    }
    await this.pause('reaction', ctx);
    const startYaw = bot.entity.yaw ?? 0;
    const startPitch = bot.entity.pitch ?? 0;
    const deltaYawDeg = normalizeAngleDeg(((targetYaw - startYaw) * 180) / Math.PI);
    const deltaPitchDeg = ((clampedPitch - startPitch) * 180) / Math.PI;
    const yawMs = (Math.abs(deltaYawDeg) / this.config.max_yaw_speed_deg_per_sec) * 1000;
    const pitchMs = (Math.abs(deltaPitchDeg) / this.config.max_pitch_speed_deg_per_sec) * 1000;
    const durationMs = Math.max(yawMs, pitchMs);
    if (durationMs < 20) {
      await bot.look(targetYaw, clampedPitch, true);
      return;
    }
    const steps = Math.max(1, Math.ceil(durationMs / 50));
    const stepMs = durationMs / steps;
    for (let i = 1; i <= steps; i += 1) {
      await delay(stepMs, ctx);
      const t = i / steps;
      const yaw = startYaw + (deltaYawDeg * Math.PI / 180) * t;
      const pitch = startPitch + (deltaPitchDeg * Math.PI / 180) * t;
      await bot.look(yaw, pitch, true);
    }
  }

  /** Wait for attack cooldown when humanize is on. */
  async attackCooldown(lastAttackAt: number, ctx?: JobContext | null): Promise<void> {
    throwIfInterrupted(ctx);
    if (!this.config.enabled) return;
    const wait = this.config.attack_cooldown_ms - (Date.now() - lastAttackAt);
    if (wait > 0) await delay(wait, ctx);
  }
}
