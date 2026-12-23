# Contributing

## Set up and run checks

Use [Node.js](https://nodejs.org/) 24 and [Bun](https://bun.sh/) 1.3.13 to match CI and the release workflow. The published package follows the Node.js requirement of the pinned Pi coding agent. When updating Pi, check `engines.node` and the README requirements together.

From the repository root:

```bash
bun install --frozen-lockfile
bun run check
npm pack --dry-run
```

After installation, `bun run check` runs the version check, TypeScript check, and offline tests. It does not need `agy`, an Antigravity login, or access to remote services. CI also checks which files would ship with `npm pack --dry-run`.

## Try the extension in Pi

On a machine with `agy` installed, load the checkout directly instead of installing it into your Pi configuration:

```bash
AGY_BRIDGE_DEBUG=1 bun run pi --no-extensions --no-session -e ./src/extension/index.ts
```

Pi loads only the explicitly requested extension and does not save the Pi session. The bridge still uses your normal Antigravity login and bridge state. Run `/agy-bridge:doctor`, then use `/login` if needed and `/model` to pick an `agy` model. Debug mode writes to stderr and saves JSON artifacts in a temporary directory (or in `AGY_BRIDGE_DEBUG_DIR` if set). Use synthetic prompts in a scratch workspace. Debug logs and artifacts can contain prompts, paths, tool arguments and results, and model responses. Do not post raw logs or artifacts.

## Run live compatibility tests

The live suite is separate from CI. Run it when you need to check the installed `agy` and the upstream ACP contract. It needs a working `agy` login, network access, and permission to open local sockets and write Antigravity state.

The suite reads `~/.gemini/config/plugins/pi-agy-bridge/` without modifying it and reports `SKIP` unless the installed tree matches `plugin/` exactly (including no extra files). To install or refresh it, load this checkout in a fresh Pi session as shown above and send a synthetic prompt to an Antigravity model.

```bash
AGY_LIVE_TEST=1 bun run test:live
# Optionally choose a specific model ID or write a redacted log file:
AGY_LIVE_TEST=1 AGY_LIVE_MODEL='your-model-id' AGY_LIVE_LOG=1 bun run test:live
```

Replace `your-model-id` with an actual ID before running the second command. Set `AGY_LIVE_LOG=1` (or an explicit path) to save redacted diagnostics to a file; by default, live runs print progress to stdout and leave no log files behind. Without `AGY_LIVE_TEST=1`, the runner prints `SKIP` and exits without launching `agy`.

Live runs send synthetic prompts, images, and tool results to Antigravity using your existing login and can consume quota. They use a temporary workspace and a separate per-run app-data directory, which the runner attempts to remove when it finishes. It redacts common credential patterns and home paths in the summary, but check the output yourself before sharing it. Never include credentials, private paths, or private prompts and files in a report.

| Status | Meaning |
| --- | --- |
| `PASS` | The scenario met its expectations. |
| `FAIL` | A scenario failed or hit an unexpected error. Inspect the detail. |
| `INCONCLUSIVE` | A quota, rate, capacity, or availability limit prevented a result. |
| `SKIP` | The run was not enabled or a prerequisite was unavailable, such as `agy`, sign-in, or permissions. |

`FAIL` makes the suite exit nonzero. `SKIP` and `INCONCLUSIVE` do not, so check the summary before reporting a live pass.

## Release (maintainers)

Start from a clean local `main` (including no untracked files) that matches `origin/main`, preview the release, then run it without `--dry-run`:

```bash
bun run release -- patch --dry-run
bun run release -- patch
```

Use `patch`, `minor`, `major`, or an explicit higher stable `X.Y.Z`. The helper runs `bun run check` and `npm pack --dry-run`, bumps `package.json` and `plugin/plugin.json`, creates the release commit and `vX.Y.Z` tag, and pushes `main` and the tag atomically to `origin`. The tag triggers the [Release workflow](.github/workflows/release.yml) to publish to npm and create the GitHub Release.

Use the release helper rather than hand-pushing tags, and never force-push or move a published tag. If a push or workflow fails, inspect local refs, `origin`, and npm before retrying. If you enable a GitHub branch ruleset on `main`, require `CI / check` and grant the Admin role bypass so the release push can land directly.
