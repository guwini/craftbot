# Architecture

Craftbot is a stdio MCP server around one trusted Mineflayer client. Agents reach the game only through MCP tools or sandboxed skills.

## Data flow

```text
Minecraft server
      |
  Mineflayer bot (trusted runtime only)
      |
      +--> PerceptionService --> observed map (SQLite) --> profile-filtered output
      |
      +--> PlayerApi <--> MCP tools
                |
                +--> JSON bridge <--> sandbox worker <--> skill code
```

## Modules

| Path | Responsibility |
| --- | --- |
| `src/index.ts` | Starts the stdio MCP server and handles shutdown. |
| `src/config.ts` | Loads, merges, and validates config. |
| `src/mcp/` | Registers tools and prompts, filters tools by role, and traces calls. |
| `src/runtime/` | Bot lifecycle, events, jobs, watchers, sandbox, traces, and screenshots. |
| `src/perception/` | Visibility checks, observed map, profiles, sounds, and perception output. |
| `src/actions/` | Player API actions, validation, built-ins, and human pacing. |
| `src/library/` | Skill repository, aliases, static checks, tests, edit pipeline, and analysis. |
| `src/memory/` | Per-server waypoints, containers, notes, and goals. |
| `src/util/` | Shared helpers for files, IDs, geometry, and errors. |
| `builtin/` | Trusted helper modules copied into the data directory. |
| `seed/library/` | Initial skill, test, and aliases for a new library. |

## Boundaries

- The raw Mineflayer bot stays inside trusted runtime code. Only `PerceptionService` reads raw blocks and entities, and it returns filtered views and opaque handles.
- Agents never choose file paths. Library edits go through drafts and the edit pipeline: static gate, mocked test, git commit, and rollback support.
- Committed imports are limited to library modules. Trusted `builtin/` helpers resolve first and cannot be shadowed.
- Skill and test code runs in a child process and a restricted `vm` context. API calls cross a JSON-only bridge and are checked against an allowlist. Steps, time, and progress are limited.
- Roles are checked when tools are registered and again when a tool runs.

## Runtime

The `player` role connects, observes, acts, waits for events, manages jobs and watchers, and runs committed skills with `skills_run`. Watcher rules are fixed data: they can interrupt a job, notify, or run `eat` / `equip_best_tool`. Rules cannot execute arbitrary code.

The `curator` role has no game tools, bot connection, watchers, or `skills_run`. It reads traces and maintenance reports, then edits the library within usage and change-budget limits. Skill updates with a real-run baseline are automatically rolled back after a clear regression.

Every tool call and real skill run is recorded in SQLite. Analysis uses these traces for repeated sequences, duplicate code, coverage gaps, flaky skills, and alias cleanup.

## Storage

- `data_dir/library` is its own git repository. Drafts and rollout state live under `.craftbot/`, which is ignored by git.
- `data_dir/worlds/<server-id>` holds the observed block and entity map plus world memory.
- `data_dir/traces/traces.db` holds tool-call and skill-run traces.
- `data_dir/builtin` is refreshed from the repository on each start.

See [Security model](security.md) for the trust boundaries and known limits.
