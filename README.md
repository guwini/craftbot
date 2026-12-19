# Craftbot

Craftbot is an MCP stdio server for Minecraft Java Edition. It lets a language model play as a normal offline-mode survival player through a limited Player API. A second "curator" role can inspect usage traces and improve the bot's JavaScript skill library.

Craftbot connects to an existing Minecraft server. It does not start or manage a server.

## How it works

- **Normal client.** The bot uses offline authentication and a configured local username. It is never an operator. Chat messages starting with `/` are rejected.
- **Limited perception.** The bot sees only what is in its field of view and line of sight. Seen blocks and entities are stored in a per-server map with opaque handles. Raw chunks and entity lists are never exposed.
- **Sandboxed skills.** Skills run in a separate process and a restricted JavaScript context. They can use only the allowed Player API methods, with step, time, and progress limits.
- **Controlled library edits.** Agents never choose file paths. Skill changes go through drafts, static checks, mocked tests, and git commits, with rollback support.
- **Role separation.** `player` can use game tools and run skills. `curator` can read traces, analyze the library, and propose edits, but cannot play or run skills. `all` combines both roles.

The default Minecraft version is `26.4`. Its dependencies use pinned upstream fork commits. See [Design decisions](DECISIONS.md).

## Requirements

- Node.js **26 or newer** (tested on 26.15.1).
- npm.
- An offline-mode Minecraft server matching `server.version`.
- Optional: Chrome or Chromium for screenshots. Screenshots are disabled by default.

## Install

```bash
npm install
npm run build
```

## Configure

Copy the example and edit it:

```bash
cp config.example.json config.json
```

Config is loaded in this order: `--config <path>`, `MC_AGENT_CONFIG`, `./config.json`, then built-in defaults. Environment variables override file values.

Common environment variables:

| Variable | Purpose |
| --- | --- |
| `MC_AGENT_HOME` | Data directory. Default is `~/.craftbot`. |
| `MC_AGENT_ROLE` | `player`, `curator`, or `all`. |
| `MC_AGENT_PROFILE` | Perception profile: `strict`, `standard`, or `lenient`. |
| `MC_AGENT_SERVER_HOST`, `MC_AGENT_SERVER_PORT` | Minecraft server address. |
| `MC_AGENT_USERNAME` | Offline username. |
| `MC_AGENT_VERSION` | Minecraft version. Default is `26.4`. |
| `MC_AGENT_SCREENSHOT` | Set to `1`, `true`, `yes`, or `on` to enable screenshots. |
| `CRAFTBOT_LOG_LEVEL` | `debug`, `info`, `warn`, or `error`. Logs go to stderr. |

`config.example.json` shows all settings and defaults. The main sections are `server`, `agent`, `humanize`, `limits`, `perception`, `events`, `watchers`, and `library`.

Perception profiles:

- `strict` hides coordinates, biome, light level, and numeric angles.
- `standard` shows coordinates, biome, and light level.
- `lenient` also shows numeric look angles, bearings, and time ticks.

## Run as an MCP server

```bash
MC_AGENT_HOME="$HOME/.craftbot" MC_AGENT_ROLE=player node dist/index.js
```

Stdout is reserved for MCP messages. Logs go to stderr.

Example MCP client configuration:

```json
{
  "mcpServers": {
    "craftbot-player": {
      "command": "node",
      "args": ["/absolute/path/to/craftbot/dist/index.js", "--config", "/absolute/path/to/craftbot/config.json"],
      "env": { "MC_AGENT_ROLE": "player" }
    },
    "craftbot-curator": {
      "command": "node",
      "args": ["/absolute/path/to/craftbot/dist/index.js", "--config", "/absolute/path/to/craftbot/config.json"],
      "env": { "MC_AGENT_ROLE": "curator" }
    }
  }
}
```

The server always registers the MCP prompts `player` and `curator` from `prompts/player.md` and `prompts/curator.md`.

## Data directory

`data_dir` (default `~/.craftbot`) contains:

```text
library/                    git-backed skill library (branch main)
  skills/<name>.js
  lib/<name>.js
  tests/<name>.test.js
  aliases.json
  .craftbot/drafts/         pending drafts
  .craftbot/state/          rollout state
traces/traces.db            tool calls and skill runs
worlds/<server-id>/
  map.db                    observed blocks and entities
  waypoints.json
  containers.json
  goals.json
  notes.md
builtin/                    trusted helper copy
```

## Development

```bash
npm run typecheck
npm run build
npm run lint
npm test
```

Tests cover visibility filtering, trace analysis, duplicate detection, the static skill gate, aliases, and a stdio smoke test for both roles.

## Documentation

- [Architecture](docs/architecture.md)
- [Security model](docs/security.md)
- [Design decisions](DECISIONS.md)
