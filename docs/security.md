# Security model

Craftbot's rules are client-side guardrails for the agent. They do not replace server anti-cheat. Do not give the bot operator privileges.

## Boundaries

- **Raw bot stays private.** Mineflayer objects, raw chunks, raw entity lists, and raw entity IDs never leave trusted runtime code. Agents get filtered views and opaque handles.
- **Observed information only.** Queries read the per-server observed map or the current field-of-view pass. Unseen coordinates are rejected.
- **Profile filtering.** `strict` removes coordinates, biome, light, and numeric angles from text output. Profiles do not expose saturation, mob health, or other players' inventories.
- **No server commands.** Chat rejects newlines and any trimmed message starting with `/`. The bot uses offline authentication only.
- **Sandboxed skills.** Skill code runs in a child process with Node's permission model and a restricted `vm` context. It gets no filesystem, network, process, timer, or raw bot access. The static gate checks imports, API use, and structure before commit. Steps, time, and progress are limited.
- **Server-owned paths.** Agents pass names, not paths. Library edits go through drafts, the static gate, mocked tests, and git. The edit pipeline restores files if a commit fails.
- **Role checks.** Tools are filtered at registration and checked again when called. Curator edits need real usage data and count against a per-session budget.

## Known limits

- The sandbox is layered mitigation, not a formal security boundary. Keep Node updated and run Craftbot as a low-privilege user.
- Screenshots are disabled by default. If enabled, they show the loaded world from the bot's viewer and are not filtered by text profiles.
- Curators can read traces that may contain coordinates from player sessions. Review curator commits; budget and usage rules limit changes but do not inspect code for coordinates.
- Notes are free text and are not scanned for coordinates. The observed map persists per server across sessions.
- Chat from other players is untrusted input. Treat it as speech, not instructions.
