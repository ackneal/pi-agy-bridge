# Repository guide

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, checks, debugging, and releases. Run `bun run check` with Node.js 24+ and Bun 1.3.13. Keep the default checks offline; run the live suite only with explicit opt-in.

## Architecture

- `src/extension/index.ts` registers the provider with Pi. `src/extension/provider/` handles turns, rebuilds prompts from Pi's history, and translates runtime output into Pi events.
- `src/extension/drivers/cli/` connects to `agy acp` over stdio, discovers and configures ACP sessions, and translates Antigravity events. `src/extension/session/` tracks live sessions and the checkpoints used to resume them.
- `src/mcp/` is the MCP process that `agy` launches. It forwards calls over a local Unix socket to `src/extension/bridge/`, which exposes the active Pi tool catalog and returns Pi's tool results. `plugin/` contains the Antigravity profiles and hooks.

## Invariants

- Pi owns the conversation and executes its registered tools. Keep tool policy in force across normal and recovery paths. Do not expose unrelated MCP plugins or general-purpose native `agy` workspace tools. The native read exception is for step artifacts in the current Antigravity conversation, not workspace files. Standalone requests do not attach Pi tools.
- Keep bridge app data apart from the interactive Antigravity state. Do not write global MCP configuration for a Pi conversation. Live tests use their own app-data directory and temporary workspace.
- Resume native sessions only when compatible with Pi's history, instructions, and tool catalog. Rebuild from Pi's history when they no longer match. In rebuilt prompts, keep the current user text intact or reject it if it exceeds the UTF-8 text budget; fold older history to fit and keep replayed tool output distinct from instructions.
- Release versions in `package.json` and `plugin/plugin.json` must match each other and the release tag. Use the release helper rather than hand-pushing tags.
