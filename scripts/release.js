import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const manifestPaths = ["package.json", "plugin/plugin.json"];
const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const mainRef = "refs/heads/main";

function run(command, args, capture = false) {
  const stdio = capture ? ["ignore", "pipe", "inherit"] : "inherit";
  // Verify and publish the real Git objects even if the checkout uses replacement refs.
  const env = { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" };
  return execFileSync(command, args, { cwd: root, stdio, env, encoding: "utf8" });
}

function git(...args) {
  return run("git", args, true).trim();
}

function parseVersion(value) {
  if (typeof value !== "string" || !stableVersion.test(value)) {
    throw new Error(`Expected a stable SemVer version, got ${JSON.stringify(value)}.`);
  }

  const parts = value.split(".").map(Number);
  // npm's numeric limit also keeps stable versions shorter than its 256-character limit.
  if (parts.some((part) => !Number.isSafeInteger(part))) {
    throw new Error("Version component exceeds the npm version limit (Number.MAX_SAFE_INTEGER).");
  }

  return parts;
}

function nextVersion(current, request) {
  const parts = parseVersion(current);
  const index = ["major", "minor", "patch"].indexOf(request);
  if (index !== -1) {
    parts[index] += 1;
    const bumped = parts.map((part, i) => i > index ? 0 : part).join(".");
    parseVersion(bumped);
    return bumped;
  }

  const requested = parseVersion(request);
  const difference = requested.findIndex((part, i) => part !== parts[i]);
  if (difference === -1 || requested[difference] < parts[difference]) {
    throw new Error(`Release version must be greater than ${current}.`);
  }

  return request;
}

function originUrl() {
  const fetchUrl = git("remote", "get-url", "origin");
  if (git("remote", "get-url", "--push", "--all", "origin") !== fetchUrl) {
    throw new Error("Origin must have one push URL that matches its fetch URL.");
  }

  return fetchUrl;
}

function workingTreeStatus() {
  return run("git", ["--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none"], true).trimEnd();
}

function verifyRepository(base, tag, tagRef) {
  if (git("branch", "--show-current") !== "main") throw new Error("You must be on main.");
  if (workingTreeStatus()) throw new Error("The working tree and index must be clean.");
  if (git("tag", "--list", tag)) throw new Error(`Tag ${tag} already exists locally.`);
  const url = originUrl();

  const refs = new Map(git("ls-remote", "--refs", "origin", mainRef, tagRef).split("\n").map((line) => {
    const [object, ref] = line.split("\t");
    return [ref, object];
  }));
  if (refs.get(mainRef) !== base || git("rev-parse", mainRef) !== base) {
    throw new Error("Local main must match live origin main.");
  }
  if (refs.has(tagRef)) throw new Error(`Tag ${tag} already exists on origin.`);

  return url;
}

function verifyMain(expected) {
  if (git("branch", "--show-current") !== "main" || git("rev-parse", mainRef) !== expected) {
    throw new Error("Local main changed during release.");
  }
}

function verifyCommitInputs(base, contents) {
  verifyMain(base);

  const expectedStatus = manifestPaths.map((path) => ` M ${path}`).join("\n");
  if (workingTreeStatus() !== expectedStatus) throw new Error("Unexpected working tree or index changes during release.");

  verifyManifestContents(contents, "changed during release checks");
}

function verifyManifestContents(contents, reason) {
  for (const [i, path] of manifestPaths.entries()) {
    if (readFileSync(join(root, path), "utf8") !== contents[i]) throw new Error(`${path} ${reason}.`);
  }
}

function verifyCommit(base, commit, contents, message) {
  const parent = git("show", "-s", "--format=%P", commit);
  const files = git("diff-tree", "--no-commit-id", "--name-only", "-r", "--no-renames", base, commit);
  if (parent !== base || files !== manifestPaths.join("\n") || git("show", "-s", "--format=%B", commit) !== message) {
    throw new Error("Commit does not match the expected release commit.");
  }

  for (const [i, path] of manifestPaths.entries()) {
    const mode = git("ls-tree", "--format=%(objectmode)", base, path);
    if (git("ls-tree", "--format=%(objectmode)", commit, path) !== mode || run("git", ["cat-file", "blob", `${commit}:${path}`], true) !== contents[i]) {
      throw new Error(`Commit does not contain the expected ${path}.`);
    }
  }
}

function checkRelease() {
  run("bun", ["run", "check"]);
  run("npm", ["pack", "--dry-run"]);
}

function release() {
  const [request, flag, ...extra] = process.argv.slice(2);
  if (!request || request.startsWith("-") || (flag !== undefined && flag !== "--dry-run") || extra.length) {
    throw new Error("Usage: bun run release -- <patch|minor|major|X.Y.Z> [--dry-run]");
  }

  const base = git("rev-parse", "HEAD");
  const baseContents = manifestPaths.map((path) => run("git", ["cat-file", "blob", `${base}:${path}`], true));
  const manifests = baseContents.map((content) => JSON.parse(content));
  const current = manifests[0].version;
  const version = nextVersion(current, request);
  const tag = `v${version}`;
  const tagRef = `refs/tags/${tag}`;
  const verifiedOrigin = verifyRepository(base, tag, tagRef);

  if (flag === "--dry-run") {
    console.log(`Dry run: would release ${current} -> ${tag}. Checking and packing the current checkout.`);
    checkRelease();
    return;
  }

  const contents = manifests.map((manifest) => `${JSON.stringify({ ...manifest, version }, null, 2)}\n`);
  const message = `Release ${tag}`;
  verifyManifestContents(baseContents, "differs from the release base");

  let recovery = "Review local changes before retrying; the version manifests may have changed.";
  try {
    for (const [i, path] of manifestPaths.entries()) writeFileSync(join(root, path), contents[i]);

    run("bun", ["run", "check:version", tag]);
    checkRelease();

    verifyCommitInputs(base, contents);
    run("git", ["commit", "-m", message, "--", ...manifestPaths]);

    recovery = `The release commit may be local. Inspect it and the local tag before pushing ${tag}.`;
    const commit = git("rev-parse", "HEAD");
    verifyMain(commit);
    verifyCommit(base, commit, contents, message);
    run("git", ["tag", "-a", tag, commit, "-m", message]);

    const tagObject = git("rev-parse", `${tagRef}^{tag}`);
    if (git("rev-parse", `${tagObject}^{}`) !== commit) throw new Error(`Tag ${tag} does not point to the release commit.`);
    verifyMain(commit);
    if (originUrl() !== verifiedOrigin) throw new Error("Origin URL changed during release.");
    if (git("rev-parse", tagRef) !== tagObject) throw new Error(`Local tag ${tag} changed during release.`);

    recovery = `The release commit and tag remain local. Inspect origin before retrying with \`git ls-remote --refs origin ${mainRef} ${tagRef}\`. Do not rerun the version bump.`;
    // The verified single parent makes this a fast-forward; the exact lease also rejects rewinds and deletion.
    run("git", ["push", "--atomic", "--no-follow-tags", `--force-with-lease=${mainRef}:${base}`, "origin", `${commit}:${mainRef}`, `${tagObject}:${tagRef}`]);
  } catch (error) {
    console.error(recovery);
    throw error;
  }

  console.log(`Pushed ${tag} to origin with main. The tag triggers the release workflow.`);
}

try {
  release();
} catch (error) {
  console.error(`Release failed: ${error.message}`);
  process.exitCode = 1;
}
