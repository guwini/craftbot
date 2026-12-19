import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ENTRY = path.resolve('dist/index.js');

function cleanEnv(home: string, role: 'player' | 'curator'): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') env[key] = value;
  }
  env.MC_AGENT_HOME = home;
  env.MC_AGENT_ROLE = role;
  env.MC_AGENT_PROFILE = 'strict';
  env.CRAFTBOT_LOG_LEVEL = 'error';
  return env;
}

async function connectClient(home: string, role: 'player' | 'curator'): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ENTRY],
    env: cleanEnv(home, role),
    stderr: 'ignore',
  });
  const client = new Client({ name: 'craftbot-smoke', version: '0.1.0' });
  await client.connect(transport);
  return client;
}

function firstText(result: unknown): string {
  const content = (result as { content?: Array<{ type?: string; text?: string }> }).content ?? [];
  const block = content.find((c) => c.type === 'text');
  return block?.text ?? '';
}

describe('stdio MCP smoke test', () => {
  it('starts the server, lists role-filtered tools and prompts, and answers status', async () => {
    if (!fs.existsSync(ENTRY)) throw new Error('dist/index.js is missing; run npm run build before the smoke test.');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'craftbot-smoke-'));
    let player: Client | null = null;
    let curator: Client | null = null;
    try {
      player = await connectClient(home, 'player');
      const playerTools = (await player.listTools()).tools.map((t) => t.name);
      expect(playerTools.length).toBeGreaterThan(30);
      expect(playerTools).toContain('bot_connect');
      expect(playerTools).toContain('look_around');
      expect(playerTools).toContain('events_wait');
      expect(playerTools).toContain('jobs_status');
      expect(playerTools).toContain('skills_run');
      expect(playerTools).toContain('skills_write');
      expect(playerTools).toContain('skills_commit');
      expect(playerTools).toContain('memory_notes');
      expect(playerTools).toContain('watchers_list');
      expect(playerTools).not.toContain('maintenance_report');
      expect(playerTools).not.toContain('traces_stats');
      expect(playerTools.every((name) => /^[a-z0-9_]+$/.test(name))).toBe(true);

      const prompts = (await player.listPrompts()).prompts.map((p) => p.name);
      expect(prompts).toContain('player');
      expect(prompts).toContain('curator');

      const status = await player.callTool({ name: 'status', arguments: {} });
      const statusJson = JSON.parse(firstText(status)) as { ok?: boolean; connected?: boolean; reason?: string };
      expect(statusJson.ok).toBe(false);
      expect(statusJson.connected).toBe(false);
      expect(statusJson.reason).toBe('not_connected');

      const list = await player.callTool({ name: 'skills_list', arguments: {} });
      const listJson = JSON.parse(firstText(list)) as { ok?: boolean; skills?: Array<{ name: string }> };
      expect(listJson.ok).toBe(true);
      expect((listJson.skills ?? []).map((s) => s.name)).toContain('example_chop_log');

      const promptResult = await player.getPrompt({ name: 'player' });
      expect(promptResult.messages.length).toBeGreaterThan(0);
      const promptText = promptResult.messages.map((m) => (m.content.type === 'text' ? m.content.text : '')).join('\n');
      expect(promptText.length).toBeGreaterThan(200);

      await player.close();
      player = null;

      curator = await connectClient(home, 'curator');
      const curatorTools = (await curator.listTools()).tools.map((t) => t.name);
      expect(curatorTools).toContain('maintenance_report');
      expect(curatorTools).toContain('traces_stats');
      expect(curatorTools).toContain('traces_recent');
      expect(curatorTools).toContain('skills_commit');
      expect(curatorTools).not.toContain('skills_run');
      expect(curatorTools).not.toContain('dig');
      expect(curatorTools).not.toContain('bot_connect');
      expect(curatorTools).not.toContain('events_wait');
      expect(curatorTools).not.toContain('watchers_set');
    } finally {
      try { if (player) await player.close(); } catch { /* ignore */ }
      try { if (curator) await curator.close(); } catch { /* ignore */ }
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 40000);
});
