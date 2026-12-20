import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: devNull };
const localEnvVars = execFileSync("git", ["rev-parse", "--local-env-vars"], {
  env: { PATH: process.env.PATH },
  encoding: "utf8",
});
for (const name of localEnvVars.trim().split(/\r?\n/)) delete env[name];

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function fixture(t: TestContext, version = "0.7.1") {
  const root = mkdtempSync(join(tmpdir(), "bridge-release-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const repo = join(root, "repo");
  const origin = join(root, "origin.git");
  mkdirSync(repo);
  git(root, "init", "--bare", "--initial-branch=main", origin);
  git(repo, "init", "--initial-branch=main");
  git(repo, "config", "user.name", "Release Fixture");
  git(repo, "config", "user.email", "fixture@example.invalid");
  git(repo, "config", "commit.gpgSign", "false");
  git(repo, "config", "tag.gpgSign", "false");
  git(repo, "remote", "add", "origin", origin);

  for (const dir of ["scripts", "plugin", "src"]) mkdirSync(join(repo, dir));
  for (const file of ["scripts/release.js", "scripts/check-version.js", "src/version.js"]) {
    copyFileSync(new URL(`../${file}`, import.meta.url), join(repo, file));
  }
  writeFileSync(join(repo, "package.json"), JSON.stringify({
    name: "release-fixture",
    version,
    type: "module",
    scripts: {
      release: "node scripts/release.js",
      check: "node scripts/check.js",
      "check:version": "node scripts/check-version.js",
    },
  }, null, 2) + "\n");
  writeFileSync(join(repo, "plugin/plugin.json"), JSON.stringify({ name: "release-fixture", version }) + "\n");
  writeFileSync(join(repo, "scripts/check.js"), `
    import { execFileSync } from "node:child_process";
    import { appendFileSync } from "node:fs";
    import { version } from "../src/version.js";
    console.log("fixture check: " + version);
    if (process.env.FIXTURE_CHECK_FAIL) process.exit(1);
    if (process.env.FIXTURE_APPEND_MANIFEST) appendFileSync("package.json", " ");
    if (process.env.FIXTURE_GIT) execFileSync("git", JSON.parse(process.env.FIXTURE_GIT));
    const main = process.env.FIXTURE_REMOTE_MAIN;
    if (main) {
      const origin = execFileSync("git", ["remote", "get-url", "origin"], { encoding: "utf8" }).trim();
      const ref = "refs/heads/main";
      execFileSync("git", ["-C", origin, "update-ref", ...(main === "delete" ? ["-d", ref] : [ref, main])]);
    }
  `);
  git(repo, "add", ".");
  git(repo, "commit", "-m", "Initial commit");
  git(repo, "push", "origin", "main");

  function release(args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
    const result = spawnSync("bun", ["run", "release", "--", ...args], {
      cwd: repo,
      encoding: "utf8",
      env: { ...env, npm_config_cache: join(root, "npm-cache"), ...extraEnv },
      timeout: 10_000,
    });
    assert.ifError(result.error);
    return { status: result.status, output: result.stdout + result.stderr };
  }

  function snapshot() {
    return {
      refs: git(repo, "show-ref"),
      originRefs: git(origin, "show-ref"),
      changes: git(repo, "--no-optional-locks", "status", "--porcelain"),
      index: readFileSync(join(repo, ".git/index")),
      manifests: ["package.json", "plugin/plugin.json"].map((file) => readFileSync(join(repo, file), "utf8")),
    };
  }

  function nextOriginCommit() {
    const parent = git(origin, "rev-parse", "refs/heads/main");
    return git(origin, "-c", "user.name=Release Fixture", "-c", "user.email=fixture@example.invalid",
      "commit-tree", `${parent}^{tree}`, "-p", parent, "-m", "Advance origin main");
  }

  return { repo, origin, release, snapshot, nextOriginCommit };
}

for (const row of [
  { name: "patch", request: "patch", expected: "0.7.2" },
  { name: "minor", request: "minor", expected: "0.8.0" },
  { name: "major", request: "major", expected: "1.0.0" },
  { name: "explicit version", request: "12.34.56", expected: "12.34.56" },
  { name: "largest npm version", request: "9007199254740991.9007199254740991.9007199254740991", expected: "9007199254740991.9007199254740991.9007199254740991" },
]) {
  test(`release dry-run plans ${row.name} and leaves Git and manifests untouched`, (t) => {
    const { repo, release, snapshot } = fixture(t);
    const before = snapshot();

    const result = release([row.request, "--dry-run"]);

    assert.equal(result.status, 0, result.output);
    assert.ok(result.output.includes(`v${row.expected}`), result.output);
    assert.match(result.output, /fixture check: 0\.7\.1/);
    assert.match(result.output, /release-fixture-0\.7\.1\.tgz/);
    assert.deepEqual(snapshot(), before);
    assert.equal(existsSync(join(repo, ".git/FETCH_HEAD")), false);
  });
}

for (const row of [
  { name: "missing version", args: [], expected: /Usage:/ },
  { name: "unknown flag", args: ["patch", "--force"], expected: /Usage:/ },
  { name: "prerelease", args: ["1.0.0-rc.1"], expected: /stable SemVer/ },
  { name: "build suffix", args: ["1.0.0+build"], expected: /stable SemVer/ },
  { name: "leading zero", args: ["1.00.0"], expected: /stable SemVer/ },
  { name: "same version", args: ["0.7.1"], expected: /greater than 0\.7\.1/ },
  { name: "lower version", args: ["0.6.9"], expected: /greater than 0\.7\.1/ },
  { name: "oversized explicit component", args: ["9007199254740992.0.0"], expected: /npm version limit/ },
  { name: "oversized explicit version", args: [`${"1".repeat(257)}.0.0`], expected: /npm version limit/ },
  { name: "patch overflow", version: "0.0.9007199254740991", expected: /npm version limit/ },
  { name: "minor overflow", version: "0.9007199254740991.0", args: ["minor"], expected: /npm version limit/ },
  { name: "major overflow", version: "9007199254740991.0.0", args: ["major"], expected: /npm version limit/ },
  {
    name: "wrong branch",
    arrange: ({ repo }: ReturnType<typeof fixture>) => git(repo, "switch", "-c", "other"),
    expected: /must be on main/,
  },
  {
    name: "dirty worktree",
    arrange: ({ repo }: ReturnType<typeof fixture>) => writeFileSync(join(repo, "untracked.txt"), "dirty"),
    expected: /must be clean/,
  },
  ...["package.json", "plugin/plugin.json"].map((path) => ({
    name: `a hidden edit to ${path}`,
    arrange: ({ repo }: ReturnType<typeof fixture>) => {
      git(repo, "update-index", "--assume-unchanged", path);
      writeFileSync(join(repo, path), " ", { flag: "a" });
      assert.equal(git(repo, "--no-optional-locks", "status", "--porcelain"), "");
    },
    expected: /differs from the release base/,
  })),
  {
    name: "remote main advanced without updating the tracking ref",
    arrange: ({ repo, origin, nextOriginCommit }: ReturnType<typeof fixture>) => {
      const parent = git(repo, "rev-parse", "HEAD");
      git(origin, "update-ref", "refs/heads/main", nextOriginCommit(), parent);
      assert.equal(git(repo, "rev-parse", "origin/main"), parent);
    },
    expected: /must match live origin main/,
  },
  {
    name: "origin has a separate push destination",
    arrange: ({ repo, origin }: ReturnType<typeof fixture>) => git(repo, "config", "remote.origin.pushurl", `${origin}.other`),
    expected: /push URL that matches its fetch URL/,
  },
  {
    name: "local tag exists",
    arrange: ({ repo }: ReturnType<typeof fixture>) => git(repo, "tag", "v0.7.2"),
    expected: /already exists locally/,
  },
  {
    name: "remote tag exists without a local tag",
    arrange: ({ origin }: ReturnType<typeof fixture>) => git(origin, "tag", "v0.7.2"),
    expected: /already exists on origin/,
  },
]) {
  test(`release rejects ${row.name} before running checks or writing`, (t) => {
    const f = fixture(t, row.version);
    row.arrange?.(f);
    const before = f.snapshot();

    const result = f.release(row.args ?? ["patch"]);

    assert.equal(result.status, 1, result.output);
    assert.match(result.output, row.expected);
    assert.doesNotMatch(result.output, /fixture check:/);
    assert.deepEqual(f.snapshot(), before);
  });
}

for (const row of [
  { dryRun: true, version: "0.7.1" },
  { dryRun: false, version: "0.7.2" },
]) {
  test(`a failed check prevents release commits and tags (dry-run: ${row.dryRun})`, (t) => {
    const { release, snapshot } = fixture(t);
    const before = snapshot();

    const result = release(row.dryRun ? ["patch", "--dry-run"] : ["patch"], { FIXTURE_CHECK_FAIL: "1" });

    assert.equal(result.status, 1, result.output);
    assert.ok(result.output.includes(`fixture check: ${row.version}`), result.output);
    assert.doesNotMatch(result.output, /\.tgz/);
    const after = snapshot();
    assert.equal(after.refs, before.refs);
    assert.equal(after.originRefs, before.originRefs);
    assert.deepEqual(after.index, before.index);
    if (row.dryRun) assert.deepEqual(after, before);
    else assert.match(result.output, /Review local changes/);
  });
}

test("release pushes the bumped main and exactly its release tag", (t) => {
  const { repo, origin, release } = fixture(t);
  const parent = git(repo, "rev-parse", "HEAD");
  git(repo, "config", "push.followTags", "true");
  git(repo, "tag", "-a", "v0.7.1", "-m", "Old tag not on origin");

  const result = release(["minor"]);

  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /Release version verified: 0\.8\.0 \(v0\.8\.0\)/);
  assert.match(result.output, /fixture check: 0\.8\.0/);
  assert.match(result.output, /release-fixture-0\.8\.0\.tgz/);
  const head = git(repo, "rev-parse", "HEAD");
  assert.equal(git(repo, "rev-parse", "HEAD^"), parent);
  assert.equal(git(origin, "rev-parse", "refs/heads/main"), head);
  assert.equal(git(origin, "rev-parse", "refs/tags/v0.8.0^{}"), head);
  assert.equal(git(origin, "tag", "--list"), "v0.8.0");
  assert.equal(git(repo, "status", "--porcelain"), "");
  assert.equal(git(repo, "diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"), "package.json\nplugin/plugin.json");
  for (const path of ["package.json", "plugin/plugin.json"]) {
    assert.equal(JSON.parse(git(origin, "show", `refs/tags/v0.8.0:${path}`)).version, "0.8.0");
  }
});

test("release checks the raw base tree even when it has a replacement object", (t) => {
  const f = fixture(t);
  const base = git(f.repo, "rev-parse", "HEAD");
  git(f.repo, "switch", "--detach");
  writeFileSync(join(f.repo, "payload.txt"), "not part of this release\n");
  git(f.repo, "add", "payload.txt");
  git(f.repo, "commit", "-m", "Replacement tree with extra content");
  git(f.repo, "replace", base, git(f.repo, "rev-parse", "HEAD"));
  git(f.repo, "switch", "main");
  const before = f.snapshot();
  assert.equal(before.changes, "", "the replacement view should appear clean");

  const result = f.release(["patch"]);

  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /working tree and index must be clean/i);
  assert.deepEqual(f.snapshot(), before);
});

test("a rejected tag in an atomic push leaves both remote refs unchanged", (t) => {
  const { repo, origin, release } = fixture(t);
  const before = git(origin, "show-ref");
  writeFileSync(join(origin, "hooks/update"), '#!/bin/sh\n[ "$1" != refs/tags/v0.7.2 ]\n', { mode: 0o755 });

  const result = release(["patch"]);

  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /hook declined/);
  assert.match(result.output, /Inspect origin before retrying/);
  assert.equal(git(origin, "show-ref"), before);
  assert.equal(git(repo, "rev-parse", "refs/tags/v0.7.2^{}"), git(repo, "rev-parse", "HEAD"));
  assert.equal(git(repo, "status", "--porcelain"), "");
});

for (const row of [
  { name: "branch switch", env: { FIXTURE_GIT: '["switch","-c","other"]' }, expected: /main changed during release/ },
  { name: "local base change", env: { FIXTURE_GIT: '["commit","--allow-empty","-m","Move main"]' }, expected: /main changed during release/ },
  { name: "staged change", env: { FIXTURE_GIT: '["add","package.json"]' }, expected: /unexpected working tree or index changes/i },
  { name: "manifest edit", env: { FIXTURE_APPEND_MANIFEST: "1" }, expected: /package.json changed during release/ },
]) {
  test(`release refuses to commit after a ${row.name} during checks`, (t) => {
    const { repo, origin, release } = fixture(t);
    const refs = git(origin, "show-ref");

    const result = release(["patch"], row.env);

    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /fixture check: 0\.7\.2/);
    assert.match(result.output, row.expected);
    assert.equal(git(repo, "log", "--format=%s", "main", "HEAD").includes("Release v0.7.2"), false);
    assert.equal(git(repo, "tag", "--list"), "");
    assert.equal(git(origin, "show-ref"), refs);
  });
}

test("release does not tag or push a commit changed by a commit hook", (t) => {
  const { repo, origin, release } = fixture(t);
  const refs = git(origin, "show-ref");
  writeFileSync(join(repo, ".git/hooks/pre-commit"), '#!/bin/sh\nprintf " " >> package.json\ngit add package.json\n', { mode: 0o755 });

  const result = release(["patch"]);

  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /Commit does not contain the expected package.json/);
  assert.match(git(repo, "log", "-1", "--format=%s"), /Release v0\.7\.2/);
  assert.equal(git(repo, "tag", "--list"), "");
  assert.equal(git(origin, "show-ref"), refs);
});

for (const row of [
  { name: "advances", arrange: ({ nextOriginCommit }: ReturnType<typeof fixture>) => nextOriginCommit() },
  {
    name: "rewinds",
    arrange: ({ repo }: ReturnType<typeof fixture>) => {
      const parent = git(repo, "rev-parse", "HEAD");
      git(repo, "commit", "--allow-empty", "-m", "Second commit");
      git(repo, "push", "origin", "main");
      return parent;
    },
  },
  { name: "is deleted", arrange: () => "delete" },
]) {
  test(`release does not publish if origin main ${row.name} after preflight`, (t) => {
    const f = fixture(t);
    const main = row.arrange(f);

    const result = f.release(["patch"], { FIXTURE_REMOTE_MAIN: main });

    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /\[rejected\].*main.*stale info/);
    const refs = git(f.origin, "for-each-ref", "--format=%(objectname) %(refname)");
    assert.equal(refs, main === "delete" ? "" : `${main} refs/heads/main`);
    assert.equal(git(f.repo, "rev-parse", "refs/tags/v0.7.2^{}"), git(f.repo, "rev-parse", "HEAD"));
  });
}
