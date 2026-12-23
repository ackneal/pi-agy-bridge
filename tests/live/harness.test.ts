import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import * as acp from "@agentclientprotocol/sdk";
import { BridgeIPC } from "../../src/extension/bridge/ipc.ts";
import { PreparationCleanupError } from "../../src/extension/drivers/cli/session.ts";
import { LiveSessionRegistry } from "../../src/extension/session/session.ts";
import { DEFAULT_AGY_PLUGIN_DIR, readPluginManifest } from "../../src/extension/discovery/plugin-install.ts";
import { AuthenticationRequiredError, CompatibilityError } from "../../src/extension/shared/types.ts";
import {
  LIVE_OPT_IN_SKIP_MESSAGE,
  LIVE_PLUGIN_SKIP_MESSAGE,
  LiveCleanupError,
  LiveDisposalAudit,
  LiveInconclusiveError,
  LiveScenarioError,
  LiveSkipError,
  assertSafeIsolatedAppDataDir,
  classifyLiveOutcome,
  computeExitCode,
  createIsolatedAppDataDir,
  createLiveBrokerRoot,
  createRebuildProbe,
  createSolidPng,
  createSolidPngBase64,
  findOffloadedPayload,
  finishLiveCleanup,
  formatLiveSummaryTable,
  isLiveTestOptedIn,
  liveRoundCalls,
  redactSensitiveText,
  removeIsolatedAppDataDir,
  removeTempWorkspace,
  requireInstalledLivePlugin,
  resolveLiveLogPath,
  runLiveCleanup,
  verifyHandoffUsage,
  verifySwatches,
  waitForCancellationCleanup,
  type LiveCheckStatus,
} from "./harness.ts";

const liveRunnerPath = fileURLToPath(new URL("./agy-live.ts", import.meta.url));

describe("opt-in guard", () => {
  const cases: {
    name: string;
    env: NodeJS.ProcessEnv;
    expected: boolean;
  }[] = [
    { name: "unset AGY_LIVE_TEST", env: {}, expected: false },
    { name: "empty AGY_LIVE_TEST", env: { AGY_LIVE_TEST: "" }, expected: false },
    { name: "AGY_LIVE_TEST=0", env: { AGY_LIVE_TEST: "0" }, expected: false },
    { name: "AGY_LIVE_TEST=true", env: { AGY_LIVE_TEST: "true" }, expected: false },
    { name: "AGY_LIVE_TEST=1", env: { AGY_LIVE_TEST: "1" }, expected: true },
  ];

  for (const row of cases) {
    test(row.name, () => {
      assert.equal(isLiveTestOptedIn(row.env), row.expected);
    });
  }

  test("agy-live.ts prints SKIP message and exits 0 immediately when AGY_LIVE_TEST !== 1", () => {
    const cleanEnv = { ...process.env };
    delete cleanEnv.AGY_LIVE_TEST;

    const result = spawnSync(
      process.execPath,
      ["--experimental-transform-types", liveRunnerPath],
      {
        env: cleanEnv,
        encoding: "utf8",
        timeout: 10_000,
      },
    );

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), LIVE_OPT_IN_SKIP_MESSAGE);
  });
});

test("missing POSIX broker isolation skips all scenarios without launching agy", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "agy-live-no-uid-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [
    "--experimental-transform-types", "--import=data:text/javascript,delete%20process.getuid", liveRunnerPath,
  ], {
    env: { ...process.env, HOME: home, GEMINI_HOME: home, TMPDIR: home, PATH: "", AGY_LIVE_TEST: "1" },
    encoding: "utf8", timeout: 10_000,
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Scenario 1 \(Discovery & ACP Contract\) started/);
  assert.match(result.stdout, /Live broker isolation requires a POSIX runtime/);
  assert.match(result.stdout, /FAIL=0 INCONCLUSIVE=0 SKIP=7/);
  assert.deepEqual(await fs.readdir(home), []);
});

describe("ordinary live rounds", () => {
  const call = { type: "toolCall", id: "id", name: "ping", arguments: {} } as const;
  for (const row of [
    { stop: "stop", remaining: 0, expected: [] },
    { stop: "aborted", remaining: 1, error: /did not finish/ },
    { stop: "length", remaining: 1, error: /did not finish/ },
    { stop: "toolUse", remaining: 1, expected: [call] },
    { stop: "toolUse", remaining: 0, error: /round limit/ },
    { stop: "toolUse", remaining: 1, noCall: true, error: /without a call/ },
  ] as const) {
    test(`${row.stop} with ${row.remaining} rounds remaining: ${"error" in row ? row.error : "accepted"}`, () => {
      const check = () => liveRoundCalls({
        stopReason: row.stop,
        content: [{ type: "text", text: "expected-token" }, ...(row.stop === "toolUse" && !("noCall" in row) ? [call] : [])],
      }, [], row.remaining);

      if ("error" in row) assert.throws(check, { constructor: LiveScenarioError, message: row.error });
      else assert.deepEqual(check(), row.expected);
    });
  }

  for (const row of [
    { cause: new Error("HTTP 503 private-output"), status: "INCONCLUSIVE" },
    { cause: new Error("private-output"), status: "FAIL" },
    { cause: new AggregateError([new Error("503 private-output")], "ACP cleanup failed"), status: "FAIL" },
  ]) {
    test(`post-tool ${row.cause.message} is ${row.status} without raw diagnostics`, () => {
      const check = () => liveRoundCalls({
        stopReason: "error", errorMessage: "ACP turn failed (execution outcome unknown after tool activity; automatic replay disabled)", content: [],
      }, [{ type: "complete", reason: "error", cause: row.cause, resumable: false }], 1);

      assert.throws(check, (error) => {
        const outcome = classifyLiveOutcome(error);
        assert.equal(outcome.status, row.status);
        assert.doesNotMatch(outcome.reason, /private-output/);
        return true;
      });
    });
  }
});

test("rebuild requires both the history token and a unique latest-request suffix", () => {
  const probe = createRebuildProbe();
  const tail = probe.request.match(/REQUEST_[a-f0-9]+$/)?.[0];
  assert.ok(tail);
  assert.equal(probe.request.indexOf(tail), probe.request.length - tail.length);
  assert.ok(!probe.request.includes(probe.historyToken));
  assert.notEqual(probe.request, createRebuildProbe().request);

  assert.throws(() => probe.verify(probe.historyToken), /latest request token/);
  assert.throws(() => probe.verify(tail), /history token/);
  probe.verify(`${probe.historyToken} ${tail}`);
});

describe("tool handoff usage", () => {
  const usage = (totalTokens: number, output = 0) => ({
    input: totalTokens - output, output, cacheRead: 0, cacheWrite: 0, totalTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  });
  for (const row of [
    { name: "positive context only", context: 42, error: /positive prompt accounting/ },
    { name: "zero prompt total", context: 42, total: 0, last: 4, error: /positive prompt accounting/ },
    { name: "missing snapshot", total: 10, error: /last-call usage/ },
    { name: "snapshot exceeds total", total: 3, last: 4, error: /last-call usage/ },
    { name: "invalid context count", context: NaN, total: 10, last: 4, error: /context usage/ },
    { name: "negative context count", context: -1, total: 10, last: 4, error: /context usage/ },
    { name: "only zero context", context: 0, total: 10, last: 4, error: /context usage/ },
    { name: "initial zero context then positive", context: [0, 42], total: 10, last: 4 },
    { name: "context substituted for assistant", context: 42, total: 10, last: 4, assistant: 42, error: /split/ },
    { name: "context matches last total but not output", context: 4, total: 10, last: 4, output: 2, error: /split/ },
    { name: "earlier calls match total but not output", total: 10, last: 4, earlierOutput: 2, error: /split/ },
    { name: "missing earlier calls", total: 10, last: 4, earlier: 0, error: /split/ },
    { name: "separate context and accounting", context: 42, total: 10, last: 4 },
    { name: "no context update", total: 10, last: 4 },
  ]) {
    test(row.name, () => {
      const contexts = row.context === undefined ? [] : Array.isArray(row.context) ? row.context : [row.context];
      const check = () => verifyHandoffUsage({
        runtimeEvents: [
          ...contexts.map((count) => ({ type: "usage" as const, usage: usage(count) })),
          ...(row.total === undefined ? [] : [{ type: "accounting" as const, usage: usage(row.total, row.output),
            ...(row.last === undefined ? {} : { lastCallUsage: usage(row.last, row.output) }) }]),
        ],
        finalAssistant: { usage: usage(row.assistant ?? 4) },
        accountingUsages: row.earlier === 0 ? [] : [usage(6, row.earlierOutput)],
      });

      if (row.error) assert.throws(check, { constructor: LiveScenarioError, message: row.error });
      else assert.equal(check(), row.total);
    });
  }
});

describe("verifySwatches", () => {
  for (const row of [
    { name: "ordered swatches", answer: "Yellow, GREEN", called: true, stop: "stop" },
    { name: "guess without a tool", answer: "yellow, green", called: false, stop: "stop", error: /not called/ },
    { name: "incomplete turn", answer: "yellow, green", called: true, stop: "length", error: /did not finish/ },
    { name: "reversed order", answer: "green, yellow", called: true, stop: "stop", error: /in order/ },
    { name: "all choices", answer: "red, green, blue, yellow", called: true, stop: "stop", error: /in order/ },
  ]) {
    test(row.name, () => {
      const observed = {
        toolCallsExecuted: row.called ? [{ name: "get_second_swatch" }] : [],
        finalAssistant: { stopReason: row.stop },
        assistantText: row.answer,
      };
      const check = () => verifySwatches(observed, "yellow", "green");

      if (row.error) assert.throws(check, { constructor: LiveScenarioError, message: row.error });
      else assert.doesNotThrow(check);
    });
  }
});

describe("classifyLiveOutcome", () => {
  const cases: {
    name: string;
    error: unknown;
    expectedStatus: Exclude<LiveCheckStatus, "PASS">;
  }[] = [
    {
      name: "LiveSkipError instance",
      error: new LiveSkipError("agy binary missing"),
      expectedStatus: "SKIP",
    },
    {
      name: "CompatibilityError BINARY_NOT_FOUND",
      error: new CompatibilityError('Antigravity CLI executable "agy" was not found in PATH.', {
        code: "BINARY_NOT_FOUND",
      }),
      expectedStatus: "SKIP",
    },
    {
      name: "spawn agy ENOENT",
      error: Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" }),
      expectedStatus: "SKIP",
    },
    {
      name: "AuthenticationRequiredError instance",
      error: new AuthenticationRequiredError(),
      expectedStatus: "SKIP",
    },
    {
      name: "ACP -32000 auth required RequestError",
      error: new acp.RequestError(-32000, "Authentication required. Run /login to authenticate."),
      expectedStatus: "SKIP",
    },
    {
      name: "nested auth required message",
      error: new Error("Failed to start session", {
        cause: new Error("Open the following link to authenticate the ACP server: https://accounts.google.com/o/oauth2/auth?code=secret"),
      }),
      expectedStatus: "SKIP",
    },
    {
      name: "sandbox Unix socket listen EPERM",
      error: Object.assign(new Error("listen EPERM: operation not permitted /tmp/pab-501/1234-abcd.sock"), {
        code: "EPERM",
      }),
      expectedStatus: "SKIP",
    },
    {
      name: "sandbox TCP localhost bind EPERM from agy models",
      error: new Error('Failed to discover Antigravity CLI models via "agy models"', {
        cause: Object.assign(new Error("Command failed: agy models"), {
          stderr: "CLI failed to start - listen tcp 127.0.0.1:0: bind: operation not permitted",
        }),
      }),
      expectedStatus: "SKIP",
    },
    {
      name: "sandbox ~/.gemini write EACCES",
      error: Object.assign(
        new Error("EACCES: permission denied, mkdir '/Users/test/.gemini/pi-agy-bridge-live-abc123'"),
        { code: "EACCES" },
      ),
      expectedStatus: "SKIP",
    },
    {
      name: "LiveInconclusiveError instance",
      error: new LiveInconclusiveError("upstream 503"),
      expectedStatus: "INCONCLUSIVE",
    },
    {
      name: "HTTP 429 rate limit",
      error: new Error("ACP request failed: HTTP 429 Too Many Requests"),
      expectedStatus: "INCONCLUSIVE",
    },
    {
      name: "quota exceeded / RESOURCE_EXHAUSTED",
      error: new acp.RequestError(-32603, "Internal error", {
        details: "RESOURCE_EXHAUSTED: Monthly usage limit reached (GoUsageLimitError)",
      }),
      expectedStatus: "INCONCLUSIVE",
    },
    {
      name: "503 model overloaded",
      error: new Error("503 Service Unavailable: model is overloaded, try again later"),
      expectedStatus: "INCONCLUSIVE",
    },
    {
      name: "unavailable ACP setting is a contract failure",
      error: new Error("ACP required configuration is unavailable: model"),
      expectedStatus: "FAIL",
    },
    {
      name: "unavailable tool is not a service outage",
      error: new Error("unavailable tool"),
      expectedStatus: "FAIL",
    },
    {
      name: "upstream UNAVAILABLE status",
      error: new Error("rpc error: code = UNAVAILABLE desc = retry later"),
      expectedStatus: "INCONCLUSIVE",
    },
    {
      name: "ACP contract mismatch fails hard",
      error: new assert.AssertionError({
        message: 'Expected configOptions to include "model"',
        actual: ["mode"],
        expected: ["model"],
      }),
      expectedStatus: "FAIL",
    },
    {
      name: "secret canary leak fails hard",
      error: new Error("Canary from workspace secret.txt must never leak via native read_file"),
      expectedStatus: "FAIL",
    },
    {
      name: "assertion output cannot disguise a failure as an auth skip",
      error: new assert.AssertionError({ message: "Unexpected output: authentication required" }),
      expectedStatus: "FAIL",
    },
    {
      name: "cleanup failure takes priority over an auth skip",
      error: new AggregateError([new AuthenticationRequiredError()], "ACP preparation and cleanup failed"),
      expectedStatus: "FAIL",
    },
    {
      name: "arbitrary workspace ENOENT fails hard (not missing agy)",
      error: Object.assign(new Error("ENOENT: no such file or directory, open '/tmp/ws/missing.txt'"), {
        code: "ENOENT",
      }),
      expectedStatus: "FAIL",
    },
  ];

  for (const row of cases) {
    test(row.name, () => {
      const outcome = classifyLiveOutcome(row.error);
      assert.equal(outcome.status, row.expectedStatus);
      assert.ok(!outcome.reason.includes("/Users/test"), `Expected home dir redaction in: ${outcome.reason}`);
    });
  }
});

test("classifies nested ACP diagnostics without printing an unknown credential format", () => {
  const secret = "arbitrary-sensitive-provider-output";
  const error = new acp.RequestError(-32000, `Authentication required: ${secret}`);
  assert.deepEqual(classifyLiveOutcome(error), {
    status: "SKIP", reason: "Sign in to Antigravity CLI before running live verification.",
  });
});

describe("read-only installed plugin prerequisite", () => {
  for (const row of [
    { name: "absent", expected: false },
    { name: "exact assets", expected: true },
    { name: "same-version changed hook", expected: false },
    { name: "extra legacy MCP config", expected: false },
    { name: "symlink with matching contents", expected: false },
  ]) {
    test(row.name, async (t) => {
      const home = await fs.mkdtemp(path.join(os.tmpdir(), "agy-live-plugin-test-"));
      t.after(() => fs.rm(home, { recursive: true, force: true }));
      const manifest = await readPluginManifest(path.join(DEFAULT_AGY_PLUGIN_DIR, "plugin.json"));
      assert.ok(manifest);
      const installed = path.join(home, ".gemini", "config", "plugins", manifest.name);
      const hook = path.join(installed, "hooks", "gate-tools.js");
      const legacy = path.join(installed, "mcp_config.json");
      if (row.name !== "absent") await fs.cp(DEFAULT_AGY_PLUGIN_DIR, installed, { recursive: true });
      if (row.name === "same-version changed hook") await fs.writeFile(hook, "stale");
      if (row.name === "extra legacy MCP config") await fs.writeFile(legacy, "{}");
      if (row.name === "symlink with matching contents") {
        await fs.unlink(hook);
        await fs.symlink(path.join(DEFAULT_AGY_PLUGIN_DIR, "hooks", "gate-tools.js"), hook);
      }

      const check = requireInstalledLivePlugin(DEFAULT_AGY_PLUGIN_DIR, home);
      if (row.expected) await check;
      else await assert.rejects(check, { name: "LiveSkipError", message: LIVE_PLUGIN_SKIP_MESSAGE });

      if (row.name === "absent") await assert.rejects(fs.access(path.join(home, ".gemini")), { code: "ENOENT" });
      if (row.name === "same-version changed hook") assert.equal(await fs.readFile(hook, "utf8"), "stale");
      if (row.name === "extra legacy MCP config") assert.equal(await fs.readFile(legacy, "utf8"), "{}");
      if (row.name === "symlink with matching contents") assert.ok((await fs.lstat(hook)).isSymbolicLink());
    });
  }
});

test("broker startup never changes the ordinary per-UID socket directory", { skip: !process.getuid }, async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agy-live-broker-test-"));
  const original = process.env.TMPDIR;
  let isolated: Awaited<ReturnType<typeof createLiveBrokerRoot>> | undefined;
  const broker = new BridgeIPC([]);
  try {
    process.env.TMPDIR = tmp;
    const uid = process.getuid!();
    const ordinary = path.join(tmp, `pab-${uid}`);
    await fs.mkdir(ordinary, { mode: 0o755 });
    const mode = (await fs.stat(ordinary)).mode;
    const orphan = path.join(ordinary, "0-dead.sock");
    await fs.writeFile(orphan, "keep");

    isolated = await createLiveBrokerRoot();
    process.env.TMPDIR = isolated.root;
    try {
      await broker.start();
    } catch (error) {
      // Some offline sandboxes disallow listen after the real mkdir/chmod/orphan sweep.
      assert.match(String(error), /listen (?:EPERM|EACCES)/);
      t.diagnostic("Socket listen was blocked after isolated directory setup and orphan sweep.");
    }

    assert.equal(await fs.readFile(orphan, "utf8"), "keep");
    assert.equal((await fs.stat(ordinary)).mode, mode);
    assert.ok((await fs.stat(path.join(isolated.root, `pab-${uid}`))).isDirectory());
  } finally {
    if (original === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = original;
    try {
      await broker.close();
    } finally {
      await Promise.all([isolated?.remove(), fs.rm(tmp, { recursive: true, force: true })]);
    }
  }
});

test("live cleanup audit surfaces synthetic failures after the registry detaches the resources", async (t) => {
  const audit = new LiveDisposalAudit();
  const registry = new LiveSessionRegistry(audit.recordFailure);
  const session = registry.getOrCreate("synthetic");
  const broker = new BridgeIPC([]);
  const close = t.mock.method(broker, "close", async () => { throw new Error("private broker error"); });
  const abort = t.mock.fn(async () => { throw new Error("private process error"); });
  session.setSession({ driver: "cli", isRunning: true, onRuntimeEvent: () => () => {},
    serializeContextUpdate: () => "", submit: async () => {}, abort }, "key", broker);

  const disposal = session.dispose();
  await registry.remove(session.piSessionId);
  await disposal;
  await registry.disposeAll();

  assert.equal(close.mock.callCount(), 1);
  assert.equal(abort.mock.callCount(), 1);
  assert.throws(() => audit.assertSuccess(session), (error) => {
    assert.ok(error instanceof LiveCleanupError);
    assert.equal(error.message, "Live cleanup failed: ACP process or Pi MCP broker.");
    assert.ok(error.cause instanceof AggregateError);
    return true;
  });
  assert.throws(() => audit.assertSuccess(), { message: "Live cleanup failed: ACP process or Pi MCP broker." });
  assert.equal(audit.getFailures().length, 1);
  assert.equal(audit.getFailures()[0]?.sessionId, "synthetic");
});

describe("offload payload evidence", () => {
  for (const row of [
    { name: "exact payload with a wrapper", content: (payload: string) => `wrapper\n${payload}`, matches: true },
    { name: "tail alone", content: () => "tail-nonce", matches: false },
    { name: "one changed payload byte", content: (payload: string) => `X${payload.slice(1)}`, matches: false },
  ]) {
    test(row.name, async (t) => {
      const geminiHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-live-artifact-test-"));
      t.after(() => fs.rm(geminiHome, { recursive: true, force: true }));
      const appDataDir = createIsolatedAppDataDir("artifact-test");
      const steps = path.join(geminiHome, appDataDir, "brain", "synthetic-id", ".system_generated", "steps", "0");
      await fs.mkdir(steps, { recursive: true });
      const file = path.join(steps, "output.txt");
      const payload = `${"x".repeat(125_000)}\ntail-nonce`;
      await fs.writeFile(file, row.content(payload));

      const found = await findOffloadedPayload(geminiHome, appDataDir, "synthetic-id", payload);
      assert.equal(found, row.matches ? await fs.realpath(file) : undefined);
    });
  }
});

describe("pre-attachment cleanup", () => {
  for (const outcome of ["success", "failure", "pending"] as const) {
    test(`discovery ${outcome} shares one disposal across abort, finally and shutdown`, async (t) => {
      const audit = new LiveDisposalAudit();
      const dispose = t.mock.fn(async () => {
        if (outcome === "failure") throw new Error("private diagnostics");
        if (outcome === "pending") await new Promise<void>(() => {});
      });
      const cleanup = audit.trackDiscovery(dispose);
      const remove = t.mock.fn(async () => {});

      const aborted = cleanup();
      assert.equal(cleanup(), aborted);
      if (outcome === "failure") {
        await assert.rejects(aborted, { message: "Live cleanup failed: ACP discovery connection." });
      }
      const finish = finishLiveCleanup(() => audit.disposeAll(async () => {}), remove, 10);
      if (outcome === "success") await finish;
      else await assert.rejects(finish, outcome === "pending" ? /shutdown exceeded/ : /tracked teardown 1/);
      assert.equal(dispose.mock.callCount(), 1);
      assert.equal(remove.mock.callCount(), outcome === "success" ? 1 : 0);
    });
  }

  for (const failed of [true, false]) {
    test(`authentication error with ${failed ? "failed" : "successful"} preparation cleanup`, async (t) => {
      const audit = new LiveDisposalAudit();
      const registry = new LiveSessionRegistry(audit.recordFailure);
      const session = registry.getOrCreate("preparation");
      const auth = new AuthenticationRequiredError();
      const error = failed ? new PreparationCleanupError([auth, new Error("private diagnostics")]) : auth;
      const remove = t.mock.fn(async () => {});

      await assert.rejects(audit.observePreparation(session, Promise.reject(error)), (caught) => {
        if (failed) {
          assert.deepEqual(classifyLiveOutcome(caught), { status: "FAIL", reason: "Live cleanup failed: ACP preparation." });
        } else {
          assert.equal(caught, auth);
          assert.equal(classifyLiveOutcome(caught).status, "SKIP");
        }
        return true;
      });
      const finish = finishLiveCleanup(() => audit.disposeAll(() => registry.disposeAll()), remove, 100);
      if (failed) await assert.rejects(finish, LiveCleanupError);
      else await finish;
      assert.equal(remove.mock.callCount(), failed ? 0 : 1);
    });
  }
});

describe("cancellation cleanup deadline", () => {
  for (const row of [
    { name: "settled cleanup", cleanup: () => Promise.resolve(), expected: undefined },
    { name: "cleanup failure", cleanup: () => Promise.reject(new LiveCleanupError("Failed to stop ACP.")), expected: "Failed to stop ACP." },
    { name: "pending cleanup", cleanup: () => new Promise<void>(() => {}), expected: "Cancelled ACP prompt cleanup exceeded its deadline." },
  ]) {
    test(row.name, async () => {
      const cleanup = waitForCancellationCleanup(row.cleanup(), 10);
      if (row.expected) await assert.rejects(cleanup, { message: row.expected });
      else await cleanup;
    });
  }
});

for (const settles of [true, false]) {
  test(`final cleanup ${settles ? "drains" : "retains resources for"} a detached session after its removal deadline`, async (t) => {
    let releaseAbort!: () => void;
    const abortGate = new Promise<void>((resolve) => { releaseAbort = resolve; });
    const registry = new LiveSessionRegistry();
    const session = registry.getOrCreate("delayed-removal");
    const broker = new BridgeIPC([]);
    const close = t.mock.method(broker, "close", async () => {});
    session.setSession({ driver: "cli", isRunning: true, onRuntimeEvent: () => () => {},
      serializeContextUpdate: () => "", submit: async () => {}, abort: () => abortGate }, "key", broker);

    const removal = registry.remove(session.piSessionId);
    try {
      await assert.rejects(waitForCancellationCleanup(removal, 5), /exceeded its deadline/);
      assert.equal(registry.get(session.piSessionId), undefined);
      const removeFiles = t.mock.fn(async () => { assert.equal(close.mock.callCount(), 1); });
      const finish = finishLiveCleanup(async () => {
        await registry.disposeAll();
        await removal;
      }, removeFiles, settles ? 2000 : 5);
      assert.equal(removeFiles.mock.callCount(), 0);

      if (settles) {
        releaseAbort();
        await finish;
      } else {
        await assert.rejects(finish, /temporary resources were retained/);
      }
      assert.equal(removeFiles.mock.callCount(), settles ? 1 : 0);
    } finally {
      releaseAbort();
      await removal;
    }
  });
}

test("cleanup attempts every task and reports only safe task labels", async () => {
  const called: string[] = [];
  await assert.rejects(runLiveCleanup({
    connection: () => { throw new Error("sensitive error thrown synchronously"); },
    workspace: async () => { throw new Error("private path"); },
    appData: async () => { called.push("appData"); },
  }), (error) => {
    assert.ok(error instanceof LiveCleanupError);
    assert.deepEqual(classifyLiveOutcome(error), { status: "FAIL", reason: "Live cleanup failed: connection, workspace." });
    return true;
  });
  assert.deepEqual(called, ["appData"]);
});

for (const row of [
  { name: "auth prerequisite is a prompt-free isolated ACP session", action: "auth", code: 0 },
  { name: "rejects a reasoning update that resets the model", action: "reset", code: 1 },
  { name: "SIGINT waits for isolated cleanup", action: "SIGINT", code: 130 },
  { name: "SIGTERM waits for isolated cleanup", action: "SIGTERM", code: 143 },
] as const) {
  test(row.name, { skip: process.platform === "win32", timeout: 15_000 }, async (t) => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "agy-live-runner-test-"));
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    const manifest = await readPluginManifest(path.join(DEFAULT_AGY_PLUGIN_DIR, "plugin.json"));
    assert.ok(manifest);
    const signal = row.action === "SIGINT" || row.action === "SIGTERM" ? row.action : undefined;
    await fs.cp(DEFAULT_AGY_PLUGIN_DIR, path.join(home, ".gemini", "config", "plugins", manifest.name), { recursive: true });
    const bin = path.join(home, ".local", "bin");
    const calls = path.join(home, "calls.jsonl");
    const geminiHome = path.join(home, "gemini");
    const artifacts = path.join(home, "debug");
    const secret = "unknown-format-diagnostic-secret";
    await fs.mkdir(bin, { recursive: true });
    await fs.writeFile(path.join(bin, "agy"), `#!${process.execPath}
const fs = require('node:fs');
const log = (entry) => fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(entry) + '\\n');
const args = process.argv.slice(2);
log({ args, cwd: process.cwd(), debug: process.env.AGY_BRIDGE_DEBUG });
if (args[0] === '--version') { console.log('1.2.3'); process.exit(0); }
if (args[0] !== 'acp') process.exit(42);
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  const respond = (result) => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
  const model = { id: 'model', name: 'Model', type: 'select', currentValue: 'gemini-3.8-flash',
    options: [{ name: 'Flash', value: 'gemini-3.8-flash' }, { name: 'Other', value: 'gemini-other' }] };
  const effort = { id: 'thought_level', name: 'Effort', type: 'select', currentValue: 'high',
    options: [{ name: 'Low', value: 'low' }, { name: 'High', value: 'high' }] };
  log({ method, params });
  if (method === 'initialize') {
    respond({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
  } else if (method === 'session/new') {
    console.error(${JSON.stringify(secret)});
    if (${row.action === "auth"}) {
      const error = { code: -32000, message: ${JSON.stringify(secret)} };
      console.log(JSON.stringify({ jsonrpc: '2.0', id, error }));
    } else if (${row.action === "reset"}) {
      respond({ sessionId: 'synthetic', configOptions: [model, effort] });
    }
  } else if (method === ${JSON.stringify(acp.methods.agent.session.setConfigOption)}) {
    if (params.configId === 'thought_level') {
      model.currentValue = 'gemini-other';
      effort.currentValue = 'low';
    }
    respond({ configOptions: [model, effort] });
  }
});
`, { mode: 0o700 });

    const child = spawn(process.execPath, ["--experimental-transform-types", liveRunnerPath], {
      env: {
        ...process.env, HOME: home, GEMINI_HOME: geminiHome, TMPDIR: home, AGY_LIVE_TEST: "1", AGY_LIVE_MODEL: "",
        AGY_BRIDGE_DEBUG: "true", AGY_BRIDGE_DEBUG_DIR: artifacts,
      },
    });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
    const closed = once(child, "close");
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    if (signal) {
      for (let attempt = 0; attempt < 100; attempt++) {
        if ((await fs.readFile(calls, "utf8").catch(() => "")).includes('"session/new"')) break;
        await delay(25);
      }
      assert.match(await fs.readFile(calls, "utf8"), /session\/new/);
      assert.ok(child.kill(signal));
    }
    assert.deepEqual(await closed, [row.code, null], output);

    const entries = (await fs.readFile(calls, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    const [version, launch, initialize, sessionNew, ...later] = entries;
    assert.equal(entries.length, row.action === "reset" ? 6 : 4);
    assert.deepEqual(version.args, ["--version"]);
    const appDataDir = launch.args[launch.args.indexOf("--app-data-dir") + 1];
    assert.match(appDataDir, /^pi-agy-bridge-live-[a-f0-9]+$/);
    assert.deepEqual(launch.args, ["acp", "--stdio", "--process-per-session", "--app-data-dir", appDataDir, "--agent", "pi-standalone"]);
    assert.equal(launch.cwd, path.join(await fs.realpath(geminiHome), appDataDir));
    assert.equal(launch.debug, "0");
    assert.equal(initialize.method, "initialize");
    assert.equal(sessionNew.method, "session/new");
    if (row.action === "auth") assert.match(output, /Sign in to Antigravity CLI before running live verification/);
    if (row.action === "reset") {
      assert.deepEqual(later, [
        { method: acp.methods.agent.session.setConfigOption, params: { sessionId: "synthetic", configId: "model", value: "gemini-3.8-flash" } },
        { method: acp.methods.agent.session.setConfigOption, params: { sessionId: "synthetic", configId: "thought_level", value: "low" } },
      ]);
      assert.match(output, /Setting ACP reasoning reset the selected model/);
    }
    assert.ok(!output.includes(secret));
    await assert.rejects(fs.access(artifacts), { code: "ENOENT" });
    assert.deepEqual(await fs.readdir(geminiHome), []);
    assert.ok(!(await fs.readdir(home)).some((entry) => entry.startsWith("pi-agy-bridge-live-ws-")));
  });
}

describe("redactSensitiveText", () => {
  const homeDir = "/Users/alice";
  const cases: {
    name: string;
    input: string;
    mustNotContain: string[];
    mustContain: string[];
  }[] = [
    {
      name: "redacts Google ya29.* access tokens",
      input: "token=ya29.a0AfB_byC1234567890-xyz_SECRET leaked",
      mustNotContain: ["a0AfB_byC1234567890-xyz_SECRET"],
      mustContain: ["ya29.[REDACTED]"],
    },
    {
      name: "redacts Google AIza* API keys",
      input: "key AIzaSyD-9876543210abcdefGHIJKLMN used",
      mustNotContain: ["SyD-9876543210abcdefGHIJKLMN"],
      mustContain: ["AIza[REDACTED]"],
    },
    {
      name: "redacts Bearer tokens",
      input: "Authorization: Bearer eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig",
      mustNotContain: ["eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9"],
      mustContain: ["Bearer [REDACTED]"],
    },
    {
      name: "redacts OAuth URLs",
      input: "Open https://accounts.google.com/o/oauth2/v2/auth?client_id=123&code=4/0AdQt8qhSECRET&scope=openid now",
      mustNotContain: ["4/0AdQt8qhSECRET", "client_id=123"],
      mustContain: ["[REDACTED_OAUTH_URL]"],
    },
    {
      name: "replaces home directory with ~",
      input: "open /Users/alice/.gemini/pi-agy-bridge-live-1a2b3c/log.txt and /Users/alice/work",
      mustNotContain: ["/Users/alice"],
      mustContain: ["~/.gemini/pi-agy-bridge-live-1a2b3c/log.txt", "~/work"],
    },
  ];

  for (const row of cases) {
    test(row.name, () => {
      const actual = redactSensitiveText(row.input, { homeDir });
      for (const forbidden of row.mustNotContain) {
        assert.ok(!actual.includes(forbidden), `Redacted output leaked ${forbidden}: ${actual}`);
      }
      for (const expected of row.mustContain) {
        assert.ok(actual.includes(expected), `Expected ${expected} in: ${actual}`);
      }
    });
  }
});

describe("pure-JS PNG generator", () => {
  const cases: {
    name: string;
    width: number;
    height: number;
    rgb: readonly [number, number, number];
  }[] = [
    { name: "16x16 solid red", width: 16, height: 16, rgb: [255, 0, 0] },
    { name: "16x16 solid blue", width: 16, height: 16, rgb: [0, 0, 255] },
    { name: "4x2 solid green", width: 4, height: 2, rgb: [0, 255, 0] },
  ];

  for (const row of cases) {
    test(`encodes valid PNG structure and zlib-inflatable RGB scanlines: ${row.name}`, () => {
      const png = createSolidPng(row.width, row.height, row.rgb);
      const b64 = createSolidPngBase64(row.width, row.height, row.rgb);
      assert.deepEqual(Buffer.from(b64, "base64"), png);

      // Verify 8-byte PNG signature
      assert.deepEqual(png.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

      let offset = 8;
      const chunks: { type: string; data: Buffer }[] = [];
      while (offset < png.length) {
        const length = png.readUInt32BE(offset);
        const type = png.subarray(offset + 4, offset + 8).toString("ascii");
        const data = png.subarray(offset + 8, offset + 8 + length);
        chunks.push({ type, data });
        offset += 12 + length;
      }

      assert.equal(offset, png.length);
      assert.deepEqual(
        chunks.map((c) => c.type),
        ["IHDR", "IDAT", "IEND"],
      );

      const ihdr = chunks[0]!.data;
      assert.equal(ihdr.readUInt32BE(0), row.width);
      assert.equal(ihdr.readUInt32BE(4), row.height);
      assert.equal(ihdr[8], 8); // bit depth
      assert.equal(ihdr[9], 2); // truecolor RGB

      const raw = zlib.inflateSync(chunks[1]!.data);
      const stride = 1 + row.width * 3;
      assert.equal(raw.length, stride * row.height);
      for (let y = 0; y < row.height; y++) {
        assert.equal(raw[y * stride], 0); // Filter None
        for (let x = 0; x < row.width; x++) {
          const idx = y * stride + 1 + x * 3;
          assert.deepEqual([raw[idx], raw[idx + 1], raw[idx + 2]], [...row.rgb]);
        }
      }
    });
  }

  for (const invalid of [
    { name: "zero width", width: 0, height: 16, rgb: [255, 0, 0] as const },
    { name: "negative height", width: 16, height: -1, rgb: [255, 0, 0] as const },
    { name: "channel > 255", width: 16, height: 16, rgb: [256, 0, 0] as const },
  ]) {
    test(`rejects invalid input: ${invalid.name}`, () => {
      assert.throws(() => createSolidPng(invalid.width, invalid.height, invalid.rgb));
    });
  }
});

describe("isolated appDataDir and workspace cleanup safety", () => {
  const rejectedAppDataDirs = [
    { name: "antigravity-cli", value: "antigravity-cli" },
    { name: "pi-agy-bridge", value: "pi-agy-bridge" },
    { name: "empty string", value: "" },
    { name: "dot", value: "." },
    { name: "dot-dot", value: ".." },
    { name: "bare prefix without runId", value: "pi-agy-bridge-live-" },
    { name: "absolute path", value: "/Users/alice/.gemini/pi-agy-bridge-live-123" },
    { name: "nested path traversal", value: "pi-agy-bridge-live-123/../pi-agy-bridge" },
    { name: "slash in relative path", value: "pi-agy-bridge-live-123/sub" },
  ];

  for (const row of rejectedAppDataDirs) {
    test(`refuses unsafe appDataDir (${row.name}): ${JSON.stringify(row.value)}`, async () => {
      const fakeGeminiHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-safe-home-"));
      try {
        const protectedCli = path.join(fakeGeminiHome, "antigravity-cli");
        const protectedBridge = path.join(fakeGeminiHome, "pi-agy-bridge");
        await fs.mkdir(protectedCli, { recursive: true });
        await fs.mkdir(protectedBridge, { recursive: true });

        assert.throws(() => assertSafeIsolatedAppDataDir(row.value));
        await assert.rejects(() => removeIsolatedAppDataDir(row.value, fakeGeminiHome));

        // Both real directories must remain untouched
        assert.ok((await fs.stat(protectedCli)).isDirectory());
        assert.ok((await fs.stat(protectedBridge)).isDirectory());
      } finally {
        await fs.rm(fakeGeminiHome, { recursive: true, force: true });
      }
    });
  }

  test("deletes valid isolated pi-agy-bridge-live-<runId> while leaving siblings intact", async () => {
    const fakeGeminiHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-isolated-clean-"));
    try {
      const protectedCli = path.join(fakeGeminiHome, "antigravity-cli");
      const protectedBridge = path.join(fakeGeminiHome, "pi-agy-bridge");
      const appDataDir = createIsolatedAppDataDir("run_abc123");
      const liveDir = path.join(fakeGeminiHome, appDataDir);

      await fs.mkdir(protectedCli, { recursive: true });
      await fs.mkdir(protectedBridge, { recursive: true });
      await fs.mkdir(path.join(liveDir, "brain", "conv-1"), { recursive: true });

      await removeIsolatedAppDataDir(appDataDir, fakeGeminiHome);

      await assert.rejects(fs.access(liveDir), { code: "ENOENT" });
      assert.ok((await fs.stat(protectedCli)).isDirectory());
      assert.ok((await fs.stat(protectedBridge)).isDirectory());
    } finally {
      await fs.rm(fakeGeminiHome, { recursive: true, force: true });
    }
  });

  test("removeTempWorkspace only deletes pi-agy-bridge-live-ws-* inside tmpRoot", async () => {
    const fakeTmp = await fs.mkdtemp(path.join(os.tmpdir(), "agy-ws-root-"));
    try {
      const validWs = await fs.mkdtemp(path.join(fakeTmp, "pi-agy-bridge-live-ws-"));
      const otherDir = path.join(fakeTmp, "important-project");
      await fs.mkdir(otherDir, { recursive: true });

      await assert.rejects(() => removeTempWorkspace(otherDir, fakeTmp));
      assert.ok((await fs.stat(otherDir)).isDirectory());

      await removeTempWorkspace(validWs, fakeTmp);
      await assert.rejects(fs.access(validWs), { code: "ENOENT" });
    } finally {
      await fs.rm(fakeTmp, { recursive: true, force: true });
    }
  });
});

describe("summary table and exit code policy", () => {
  const exitCases: {
    name: string;
    statuses: LiveCheckStatus[];
    expectedCode: 0 | 1;
  }[] = [
    { name: "all PASS exits 0", statuses: ["PASS", "PASS"], expectedCode: 0 },
    { name: "all SKIP exits 0", statuses: ["SKIP", "SKIP"], expectedCode: 0 },
    { name: "PASS + INCONCLUSIVE + SKIP exits 0", statuses: ["PASS", "INCONCLUSIVE", "SKIP"], expectedCode: 0 },
    { name: "any FAIL exits 1", statuses: ["PASS", "SKIP", "INCONCLUSIVE", "FAIL"], expectedCode: 1 },
  ];

  for (const row of exitCases) {
    test(row.name, () => {
      assert.equal(
        computeExitCode(row.statuses.map((status) => ({ status }))),
        row.expectedCode,
      );
    });
  }

  test("formats summary table with version, model, totals, and redaction", () => {
    const output = formatLiveSummaryTable(
      {
        agyVersion: "1.6.1",
        model: "gemini-3.8-flash",
        durationMs: 1250,
        results: [
          { id: "1", name: "Discovery", status: "PASS", durationMs: 400, detail: "token ya29.secret_abc in /Users/bob" },
          { id: "2", name: "Boundary", status: "SKIP", durationMs: 850, detail: "listen EPERM" },
        ],
      },
      { homeDir: "/Users/bob" },
    );

    assert.match(output, /1\.6\.1/);
    assert.match(output, /gemini-3\.8-flash/);
    assert.match(output, /PASS=1 FAIL=0 INCONCLUSIVE=0 SKIP=1/);
    assert.ok(!output.includes("secret_abc"));
    assert.ok(!output.includes("/Users/bob"));
    assert.match(output, /ya29\.\[REDACTED\]/);
  });
});

describe("resolveLiveLogPath and opt-in live log file", () => {
  const fixedNow = new Date("2026-12-23T01:02:03.456Z");
  for (const row of [
    { name: "unset defaults to no log file", env: {}, expected: undefined },
    { name: "empty defaults to no log file", env: { AGY_LIVE_LOG: "   " }, expected: undefined },
    { name: "off disables log file", env: { AGY_LIVE_LOG: "OFF" }, expected: undefined },
    { name: "0 disables log file", env: { AGY_LIVE_LOG: "0" }, expected: undefined },
    { name: "false disables log file", env: { AGY_LIVE_LOG: "false" }, expected: undefined },
    {
      name: "1 creates timestamped temp log path",
      env: { AGY_LIVE_LOG: "1" },
      expected: path.resolve("/tmp/custom", "pi-agy-bridge-live-2026-12-23T01-02-03Z-abc123.log"),
    },
    {
      name: "auto creates timestamped temp log path",
      env: { AGY_LIVE_LOG: "auto" },
      expected: path.resolve("/tmp/custom", "pi-agy-bridge-live-2026-12-23T01-02-03Z-abc123.log"),
    },
    {
      name: "explicit path resolves directly",
      env: { AGY_LIVE_LOG: "/tmp/custom/run.log" },
      expected: path.resolve("/tmp/custom/run.log"),
    },
  ] as const) {
    test(row.name, () => {
      assert.equal(resolveLiveLogPath("abc123", row.env, "/tmp/custom", fixedNow), row.expected);
    });
  }

  test("opt-in AGY_LIVE_LOG writes redacted diagnostics and redacts stdout log path", async (t) => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "agy-live-log-optin-"));
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    const geminiHome = path.join(home, "gemini");
    const logFile = path.join(home, "logs", "live.log");

    const result = spawnSync(process.execPath, [
      "--experimental-transform-types", "--import=data:text/javascript,delete%20process.getuid", liveRunnerPath,
    ], {
      env: {
        ...process.env,
        HOME: home,
        GEMINI_HOME: geminiHome,
        TMPDIR: home,
        PATH: "",
        AGY_LIVE_TEST: "1",
        AGY_LIVE_LOG: logFile,
      },
      encoding: "utf8",
      timeout: 10_000,
    });

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Live log: ~\/logs\/live\.log/);
    assert.ok(!result.stdout.includes(home));

    const content = await fs.readFile(logFile, "utf8");
    assert.match(content, /Live suite started/);
    assert.match(content, /Live suite summary/);
    assert.ok(!content.includes(home));
    assert.ok(!content.includes(geminiHome));
  });
});
