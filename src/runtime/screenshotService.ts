import fs from 'node:fs';
import { createRequire } from 'node:module';
import type { Bot } from 'mineflayer';
import type { AppConfig } from '../config.js';
import { logger } from '../logger.js';
import { errorMessage } from '../util/errors.js';

export interface ScreenshotServiceDeps {
  config: AppConfig;
  getBot: () => Bot | null;
  isConnected: () => boolean;
}

interface ViewerHandle {
  close?: () => void;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Optional, config-gated, budgeted screenshot capture. Starts prismarine-viewer
 * lazily on first use and drives a local headless Chrome via puppeteer-core.
 * Text perception remains the primary interface; screenshots are auxiliary.
 */
export class ScreenshotService {
  private used = 0;
  private viewerActive = false;

  constructor(private readonly deps: ScreenshotServiceDeps) {}

  status(): Record<string, unknown> {
    const cfg = this.deps.config.perception.screenshot;
    return {
      enabled: cfg.enabled,
      used: this.used,
      max_per_session: cfg.max_per_session,
      remaining: Math.max(0, cfg.max_per_session - this.used),
      viewer_active: this.viewerActive,
    };
  }

  private findChrome(): string | null {
    const configured = this.deps.config.perception.screenshot.chrome_path.trim();
    if (configured) return fs.existsSync(configured) ? configured : null;
    const envPath = (process.env.CHROME_PATH ?? '').trim();
    if (envPath && fs.existsSync(envPath)) return envPath;
    const candidates = process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        ]
      : process.platform === 'darwin'
        ? [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Chromium.app/Contents/MacOS/Chromium',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          ]
        : [
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
            '/snap/bin/chromium',
            '/usr/bin/microsoft-edge',
          ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return null;
  }

  private closeViewer(): void {
    const bot = this.deps.getBot();
    const viewer = (bot as unknown as { viewer?: ViewerHandle } | null)?.viewer;
    if (viewer) {
      try {
        viewer.close?.();
      } catch (error) {
        logger.debug('Viewer close failed', errorMessage(error));
      }
      try {
        delete (bot as unknown as { viewer?: ViewerHandle }).viewer;
      } catch {
        // ignore
      }
    }
    this.viewerActive = false;
  }

  /** Call on disconnect/shutdown to release the viewer HTTP server. */
  onBotDisconnected(): void {
    this.closeViewer();
  }

  private startViewer(): Record<string, unknown> | null {
    const bot = this.deps.getBot();
    if (!bot) return { ok: false, reason: 'not_connected' };
    if (this.viewerActive) return null;
    const cfg = this.deps.config.perception.screenshot;
    let mineflayerViewer: ((bot: Bot, opts: Record<string, unknown>) => unknown) | undefined;
    try {
      const require = createRequire(import.meta.url);
      const mod = require('prismarine-viewer') as { mineflayer?: (bot: Bot, opts: Record<string, unknown>) => unknown };
      mineflayerViewer = mod.mineflayer ?? (mod as unknown as (bot: Bot, opts: Record<string, unknown>) => unknown);
    } catch (error) {
      return {
        ok: false,
        reason: 'screenshot_unavailable',
        detail: `prismarine-viewer is not installed or failed to load: ${errorMessage(error)}`,
        suggest: 'Install the optional dependency prismarine-viewer@1.33.0 or disable the screenshot tool.',
      };
    }
    if (typeof mineflayerViewer !== 'function') {
      return { ok: false, reason: 'screenshot_unavailable', detail: 'prismarine-viewer has no mineflayer export.' };
    }
    try {
      // prismarine-viewer sets bot.viewer with a close() method.
      (bot as unknown as { viewer?: ViewerHandle }).viewer = undefined;
      mineflayerViewer(bot, {
        port: cfg.port,
        viewDistance: cfg.view_distance,
        firstPerson: true,
        prefix: '',
      });
      if (!(bot as unknown as { viewer?: ViewerHandle }).viewer) {
        return { ok: false, reason: 'screenshot_failed', detail: 'Viewer did not initialize.' };
      }
      this.viewerActive = true;
      return null;
    } catch (error) {
      this.viewerActive = false;
      return {
        ok: false,
        reason: 'screenshot_failed',
        detail: `Viewer failed to start on port ${cfg.port}: ${errorMessage(error)}`,
        suggest: 'Check that the configured port is free and that prismarine-viewer supports the server version.',
      };
    }
  }

  async capture(): Promise<Record<string, unknown>> {
    const cfg = this.deps.config.perception.screenshot;
    if (!cfg.enabled) {
      return {
        ok: false,
        reason: 'screenshot_disabled',
        note: 'Screenshots are disabled. Text perception is the primary interface. Set perception.screenshot.enabled=true (or MC_AGENT_SCREENSHOT=1) to use the budgeted screenshot tool.',
      };
    }
    if (!this.deps.isConnected()) return { ok: false, reason: 'not_connected' };
    if (this.used >= cfg.max_per_session) {
      return {
        ok: false,
        reason: 'screenshot_budget_exceeded',
        used: this.used,
        max_per_session: cfg.max_per_session,
        note: 'Screenshot budget for this session is exhausted. Use status, look_around, scan, inspect and inventory instead.',
      };
    }
    const viewerError = this.startViewer();
    if (viewerError) return viewerError;
    const chromePath = this.findChrome();
    if (!chromePath) {
      return {
        ok: false,
        reason: 'screenshot_unavailable',
        detail: 'No Chrome/Chromium executable found.',
        suggest: 'Set perception.screenshot.chrome_path or CHROME_PATH to a Chrome/Chromium binary.',
      };
    }
    let browser: { close: () => Promise<void> } | null = null;
    try {
      let puppeteer: { launch: (opts: Record<string, unknown>) => Promise<any> };
      try {
        puppeteer = await import('puppeteer-core') as unknown as { launch: (opts: Record<string, unknown>) => Promise<any> };
      } catch (error) {
        return {
          ok: false,
          reason: 'screenshot_unavailable',
          detail: `puppeteer-core is not installed or failed to load: ${errorMessage(error)}`,
          suggest: 'Install the optional dependency puppeteer-core@26.3.0.',
        };
      }
      const browserInstance = await puppeteer.launch({
        executablePath: chromePath,
        headless: true,
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--use-gl=swiftshader',
          '--enable-webgl',
          '--ignore-gpu-blocklist',
          `--window-size=${cfg.width},${cfg.height}`,
        ],
      });
      browser = browserInstance;
      const page = await browserInstance.newPage();
      await page.setViewport({ width: cfg.width, height: cfg.height, deviceScaleFactor: 1 });
      await page.goto(`http://127.0.0.1:${cfg.port}/`, { waitUntil: 'domcontentloaded', timeout: 15000 });
      await page.waitForSelector('canvas', { timeout: 10000 });
      // Give the viewer a moment to receive chunks over socket.io and render.
      await delay(1500);
      const shot = await page.screenshot({ type: 'jpeg', quality: 72, encoding: 'base64' });
      const base64 = typeof shot === 'string' ? shot : Buffer.from(shot as Uint8Array).toString('base64');
      this.used += 1;
      return {
        ok: true,
        reason: null,
        mime_type: 'image/jpeg',
        width: cfg.width,
        height: cfg.height,
        base64_bytes: Math.round((base64.length * 3) / 4),
        used: this.used,
        remaining: Math.max(0, cfg.max_per_session - this.used),
        base64,
        note: 'Auxiliary screenshot from prismarine-viewer. Do not rely on screenshots as the main input; use text perception.',
      };
    } catch (error) {
      return {
        ok: false,
        reason: 'screenshot_failed',
        detail: errorMessage(error),
        used: this.used,
        hint: 'The viewer or headless Chrome failed. Text perception still works.',
      };
    } finally {
      if (browser) {
        try {
          await browser.close();
        } catch (error) {
          logger.debug('Browser close failed', errorMessage(error));
        }
      }
    }
  }
}
