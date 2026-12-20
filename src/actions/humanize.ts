import type { Bot } from 'mineflayer';
import type { AppConfig } from '../config.js';
import { delay, raceAbort, throwIfInterrupted, withTimeout, type JobContext } from '../runtime/context.js';
import { Interrupt } from '../util/errors.js';
import { fromBotAngles, normalizeAngleDeg, normalizeYaw, toBotAngles } from '../util/geometry.js';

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

  /** Wait until the physics tick has sent the final look packet (bounded). */
  private async settleLook(bot: Bot, yaw: number, pitch: number, ctx?: JobContext | null): Promise<void> {
    try {
      await raceAbort(withTimeout(bot.look(yaw, pitch, false), 500, 'look_wait'), ctx);
    } catch (error) {
      if (error instanceof Interrupt) throw error;
      await bot.look(yaw, pitch, true);
    }
  }

  /**
   * Turn to absolute yaw/pitch with limited angular speed. Angles use the
   * Minecraft convention (radians): yaw 0 faces south (+Z), pitch positive
   * looks down. They are converted to Mineflayer's convention for bot.look.
   */
  async smoothLook(bot: Bot, targetYaw: number, targetPitch: number, ctx?: JobContext | null, options: { react?: boolean } = {}): Promise<void> {
    throwIfInterrupted(ctx);
    const desiredYaw = normalizeYaw(targetYaw);
    const clampedPitch = Math.max(-Math.PI * 0.497, Math.min(Math.PI * 0.497, targetPitch));
    const start = fromBotAngles(bot.entity.yaw ?? 0, bot.entity.pitch ?? 0);
    if (!this.config.enabled) {
      const target = toBotAngles(desiredYaw, clampedPitch);
      await this.settleLook(bot, target.yaw, target.pitch, ctx);
      return;
    }
    if (options.react !== false) await this.pause('reaction', ctx);
    const deltaYawDeg = normalizeAngleDeg(((desiredYaw - start.yaw) * 180) / Math.PI);
    const deltaPitchDeg = ((clampedPitch - start.pitch) * 180) / Math.PI;
    const yawMs = (Math.abs(deltaYawDeg) / this.config.max_yaw_speed_deg_per_sec) * 1000;
    const pitchMs = (Math.abs(deltaPitchDeg) / this.config.max_pitch_speed_deg_per_sec) * 1000;
    const durationMs = Math.max(yawMs, pitchMs);
    if (durationMs < 20) {
      const target = toBotAngles(desiredYaw, clampedPitch);
      await this.settleLook(bot, target.yaw, target.pitch, ctx);
      return;
    }
    const steps = Math.max(1, Math.ceil(durationMs / 50));
    const stepMs = durationMs / steps;
    for (let i = 1; i <= steps; i += 1) {
      await delay(stepMs, ctx);
      const t = i / steps;
      const yaw = start.yaw + (deltaYawDeg * Math.PI / 180) * t;
      const pitch = start.pitch + (deltaPitchDeg * Math.PI / 180) * t;
      const target = toBotAngles(yaw, pitch);
      // Intermediate steps snap and let the physics tick send them smoothly.
      // The last step waits until the server has the final look angle.
      if (i < steps) await bot.look(target.yaw, target.pitch, true);
      else await this.settleLook(bot, target.yaw, target.pitch, ctx);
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
