# Design decisions

Short notes on choices that affect operators.

- **Node.js 26+.** The project targets the current LTS runtime. `better-sqlite3` 13.2.0 uses Node-API 10, and `@types/node` tracks Node 26.
- **Minecraft 26.4.** This is the default version. Published Mineflayer packages only ship complete data through 26.1, so `package.json` pins upstream fork commits for 26.4. Version 26.4.1 is not usable until upstream adds block and item data. Version 26.1 can be selected in config with the same stack.
- **Offline client only.** There is no Microsoft authentication or profile folder support. The bot always connects with `auth: 'offline'` and the configured username.
- **No server management.** Craftbot connects to a server chosen by the operator. It does not start, host, or manage Minecraft servers.
- **One perception path.** `PerceptionService` is the only module that reads raw world and entity state. It builds the observed map and applies profile filtering in one place.
- **Profiles.** `standard` is the default. `strict` hides coordinates and angles. `lenient` adds numeric look angles and time ticks.
- **Sandboxed skills.** Every skill or test runs in a fresh child process and restricted `vm` context. API calls use JSON IPC and an allowlist. Static checks and mocked tests run before commit.
- **Git-backed library.** Skills live in a separate git repository under the data directory. Changes use drafts, tests, commits, aliases for renames, and rollback.
- **Curator limits.** The curator has no game tools. It needs real usage data before editing and has a per-session commit and rollback budget. Clear regressions trigger automatic rollback after the configured number of real runs.
- **Config and logs.** Precedence is CLI `--config`, then `MC_AGENT_CONFIG`, then `./config.json`, then defaults. Environment variables override file values. stdout is reserved for MCP; logs use stderr.
