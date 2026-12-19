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

The suite reads the global `pi-agy-bridge` plugin but does not change it. It reports `SKIP` unless the installed tree matches `plugin/` exactly. To install or refresh it, load this checkout in a fresh Pi session as shown above and send a synthetic prompt to an Antigravity model. This can replace the installed plugin, including local edits, even at the same version. Back up any customizations first.

If the suite still skips the plugin check, compare `plugin/` with `~/.gemini/config/plugins/pi-agy-bridge/`. The installer leaves an otherwise current plugin alone when it contains unrelated extra files, but the live suite rejects extras. Move any extra files you own outside the plugin directory before retrying.

```bash
AGY_LIVE_TEST=1 bun run test:live
# Optionally choose a specific model ID instead of letting the runner select one:
AGY_LIVE_TEST=1 AGY_LIVE_MODEL='your-model-id' bun run test:live
```

Replace `your-model-id` with an actual ID before running the second command. Without `AGY_LIVE_TEST=1`, the runner prints `SKIP` and exits without launching `agy`.

Live runs send synthetic prompts, images, and tool results to Antigravity using your existing login and can consume quota. They use a temporary workspace and a separate per-run app-data directory, which the runner attempts to remove when it finishes. It redacts common credential patterns and home paths in the summary, but check the output yourself before sharing it. Never include credentials, private paths, or private prompts and files in a report.

| Status | Meaning |
| --- | --- |
| `PASS` | The scenario met its expectations. |
| `FAIL` | A scenario failed or hit an unexpected error. Inspect the detail. |
| `INCONCLUSIVE` | A quota, rate, capacity, or availability limit prevented a result. |
| `SKIP` | The run was not enabled or a prerequisite was unavailable, such as `agy`, sign-in, or permissions. |

`FAIL` makes the suite exit nonzero. `SKIP` and `INCONCLUSIVE` do not, so check the summary before reporting a live pass.

## Release (maintainers)

Configure branch protection manually in GitHub; these files do not apply it. In **Settings → Rules → Rulesets**, create an active branch ruleset targeting `main`. Require a pull request before merging and require the `check` job from the `CI` workflow (shown as `CI / check`). Give the repository Admin role **Always allow** bypass so an authorized maintainer can push the release commit directly. Use a PR for ordinary changes.

After the release contents have landed, start from a clean local `main` that exactly matches `origin/main`. Preview the release, then run the same command without `--dry-run` when ready to publish:

```bash
bun run release -- patch --dry-run
bun run release -- patch
```

Use `patch`, `minor`, `major`, or an explicit higher stable `X.Y.Z`. The preview checks the live remote branch and tag refs, runs `bun run check` and `npm pack --dry-run` on the current checkout, and prints the planned version and tag. It does not stage, commit, tag, or push anything.

The real run updates `package.json` and `plugin/plugin.json`, verifies the versions against `vX.Y.Z`, and creates the release commit and tag. It pushes `main` and that exact tag together in one atomic push to `origin`. The push requires the verified `main` tip to remain unchanged and only advances it by one commit. The tag starts the [Release workflow](.github/workflows/release.yml). GitHub Actions verifies the tag is on `main`, rechecks the package, publishes the tarball to npm through trusted publishing, then attaches the same tarball to a GitHub Release with generated notes. Use PR labels to group those notes (`breaking-change`, `enhancement`, `bug`, `documentation`); unmatched PRs go to **Other changes**.

If the push fails, inspect the local and remote refs before retrying. Do not rerun the version bump if the release commit and tag already exist. If the workflow fails, check whether the version reached npm before retrying; GitHub Release creation can fail after npm publishes. Do not force-push or move a published tag.
