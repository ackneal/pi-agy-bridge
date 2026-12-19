# pi-agy-bridge

[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Linux-lightgrey.svg)]()
[![Pi Extension](https://img.shields.io/badge/pi-extension-purple.svg)](https://github.com/earendil-works/pi-coding-agent)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**Use Antigravity models in Pi without changing how Pi works.**

`pi-agy-bridge` connects [Antigravity CLI (`agy`)](https://antigravity.google) models to [Pi Coding Agent](https://github.com/earendil-works/pi-coding-agent) over the Agent Client Protocol (`agy acp --stdio`). Pi manages the conversation and executes registered tools.

---

## Architecture

**Pi runs the agent. Antigravity provides the models.**

```text
Pi Coding Agent
  |  Prompts and session context
  v
pi-agy-bridge
  |  ACP over stdio (`agy acp --app-data-dir pi-agy-bridge --agent pi-bridge`)
  v
Antigravity models
  |  Eager MCP tool calls (`pi-agy-bridge_pi`)
  v
Local MCP bridge (Unix domain socket)
  |
  v
Pi tools -> Results return to the model
```

---

## Features

- **Native Pi Experience** — Keep Pi tools, extensions, skills, and session history. Tool requests run through Pi with its applicable permissions.
- **Strict Tool Boundary** — Uses a dedicated `pi-bridge` agent profile and pre-tool hooks so built-in `agy` tools (except current-conversation step artifact reads) and unrelated user MCP plugins stay blocked.
- **Isolated Bridge State** — Runs `agy acp` with `--app-data-dir pi-agy-bridge` (under `~/.gemini/pi-agy-bridge/`), reusing your existing `agy` login without polluting your interactive `agy` CLI history or summary database.
- **Session Continuity** — Reuses live sessions and loads compatible persisted conversations; reconstructs context from Pi history when branching or compacting.
- **Image Support** — Supports native prompt image attachments and images returned by Pi MCP tools.
- **Diagnostics & Quotas** — Check runtime version, plugin installation, model discovery, auth status, and account quotas with `/agy-bridge:doctor`.

---

## Requirements

| Requirement | Details |
| :--- | :--- |
| **Operating System** | macOS or Linux. Native Windows is not supported. |
| **Pi Coding Agent** | `@earendil-works/pi-coding-agent`. |
| **Antigravity CLI (`agy`)** | Install and maintain `agy` yourself (`~/.local/bin/agy` or on `PATH`). Verified with `agy 1.5.32`. |

---

## Quick Start

### 1. Install the Extension

Install from npm:

```bash
pi install npm:@ackneal/pi-agy-bridge
```

Or install from GitHub:

```bash
pi install git:github.com/ackneal/pi-agy-bridge
```

### 2. Sign In

If you are already signed in to `agy`, the bridge detects your login automatically on startup. Otherwise:

1. Run:
   ```text
   /login
   ```
2. Select **Antigravity [pi-agy-bridge]** from the provider list.
3. Complete sign-in in your browser (or authenticate externally with `agy login`).

> Startup checks and diagnostics never open a sign-in browser automatically. Use `/login` to sign in.

### 3. Select a Model

1. Open the model selector:
   ```text
   /model
   ```
2. Type `agy` to filter Antigravity models.
3. Select a model and start using Pi.

---

## Command Reference

| Command | Description |
| :--- | :--- |
| `/login` | Sign in to Antigravity through Pi. |
| `/model` | Select an available Antigravity model. |
| `/agy-bridge:doctor` | Check `agy` runtime, bridge plugin, authentication, model discovery, and quota. |

Doctor reports are user-only notifications, not model conversation messages. Without a UI, reports are written to `stderr`.

---

## How It Works

### Runtime & Plugin Isolation

On first use, the bridge installs a lightweight `pi-agy-bridge` plugin (`~/.gemini/config/plugins/pi-agy-bridge/`) containing two agent profiles (`pi-bridge` and `pi-standalone`) and a `PreToolUse` hook. Each Pi conversation attaches an isolated per-session MCP server over ACP (`mcpServers` + `eagerMcpServers`) without writing a global `mcp_config.json`.

### Usage & Quotas

Pi's usage display shows token counts and estimated costs based on configured model prices (including overrides in `models.json`). Estimates do not represent Antigravity billing or quota consumption. Run `/agy-bridge:doctor` to view live account quota buckets reported by `agy`.

### Sessions

The bridge reuses a native `agy` conversation when it matches Pi's history and workspace instructions. If Pi branches, edits system instructions, changes the active tool catalog mid-turn, or compacts a conversation, the bridge rebuilds the model context from Pi's saved messages.

---

## Configuration

### Environment Variables

| Variable | Description |
| :--- | :--- |
| `AGY_BRIDGE_DEBUG=1` | Write diagnostic logs to `stderr`. |
| `GEMINI_HOME` | Override the Gemini base state directory. Default: `~/.gemini`. Bridge session data is stored under `$GEMINI_HOME/pi-agy-bridge/`. |

> **Upgrading from `< 0.8.0`:** The legacy managed `acp` binary download, `AGY_ACP_DIR`, and `/agy-bridge:driver` have been removed. Legacy managed binary caches under `<Pi Agent Home>/pi-agy-bridge/acp/` are cleaned up automatically in the background on startup (never touching `~/.gemini/antigravity-acp/`).

---

## Troubleshooting

Run `/agy-bridge:doctor` to inspect the `agy` executable, plugin status, models, authentication, and quota.

- **`agy` executable not found:** Install `agy` at `~/.local/bin/agy` or add it to `PATH`, then run `/agy-bridge:doctor`.
- **Signed out:** Run `/login` and select **Antigravity [pi-agy-bridge]**, or run `agy login` in your terminal.
- **No models appear:** Sign in and run `/agy-bridge:doctor`. When offline, the bridge falls back to cached or built-in model metadata.
- **Enable debug logs:**
  ```bash
  export AGY_BRIDGE_DEBUG=1
  pi
  ```

---

## Development

Use [Bun](https://bun.sh) to install dependencies and Node.js (`>= 24`) to run checks and tests:

```bash
# Install dependencies
bun install

# Verify version alignment
bun run check:version

# Run TypeScript type check
bun run typecheck

# Run test suite (offline/mocked; no installed agy required)
bun run test
```
