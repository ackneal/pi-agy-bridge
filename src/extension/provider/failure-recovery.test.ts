import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { describe, type TestContext } from "node:test";
import * as acp from "@agentclientprotocol/sdk";
import { isRetryableAssistantError, retryAssistantCall, type Context, type Model, type RetryPolicy } from "@earendil-works/pi-ai";
import { SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CapabilityGateway } from "../bridge/capabilities.ts";
import { BridgeIPC } from "../bridge/ipc.ts";
import { Connection as CliConnection } from "../drivers/cli/connection.ts";
import { Driver as CliDriver } from "../drivers/cli/driver.ts";
import { AcpSessionClient, RuntimeSession as CliRuntimeSession } from "../drivers/cli/runtime.ts";
import { useAuthHomeFixture } from "./auth-home-fixture.ts";
import { Bridge, streamProvider } from "./provider.ts";

useAuthHomeFixture();

const testModel: Model<"agy"> = {
  id: "selected",
  name: "Synthetic",
  api: "agy",
  provider: "agy",
  baseUrl: "agy",
  reasoning: false,
  input: ["text"],
  contextWindow: 8192,
  maxTokens: 1024,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

const fastRetryPolicy: RetryPolicy = {
  enabled: true,
  maxRetries: 2,
  baseDelayMs: 1,
  maxAgentDelayMs: 5,
};

async function createDriverFixture(t: TestContext) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agy-recovery-cli-"));
  const previousGeminiHome = process.env.GEMINI_HOME;
  process.env.GEMINI_HOME = directory;
  t.after(async () => {
    if (previousGeminiHome === undefined) delete process.env.GEMINI_HOME;
    else process.env.GEMINI_HOME = previousGeminiHome;
    await rm(directory, { recursive: true, force: true });
  });

  const executable = path.join(directory, "agy");
  await writeFile(executable, '#!/bin/sh\necho "Antigravity CLI 1.5.32"\n', { mode: 0o755 });

  const pi = { getActiveTools: () => [], getAllTools: () => [] } as unknown as ExtensionAPI;
  const driver = new CliDriver();
  let running = false;
  t.mock.method(driver, "detectExecutable", () => executable);
  t.mock.method(driver, "installPlugin", async () => {});
  t.mock.getter(CliConnection.prototype, "isRunning", () => running);
  t.mock.method(CliConnection.prototype, "start", async () => {
    running = true;
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: { loadSession: true },
    };
  });
  t.mock.method(CliConnection.prototype, "dispose", async () => {
    running = false;
  });
  t.mock.method(CliConnection.prototype, "request", async (method: string) => {
    if (method === "session/new" || method === "session/load") {
      return {
        sessionId: "synthetic-session",
        configOptions: [
          { id: "model", name: "model", type: "select" as const, currentValue: "default", options: [{ name: "selected", value: "selected" }] },
          { id: "thinking_level", name: "thinking_level", type: "select" as const, currentValue: "low", options: [{ name: "low", value: "low" }, { name: "high", value: "high" }] },
        ],
      };
    }
    if (method === "session/set_config_option" || method === "session/setConfigOption") {
      return {
        configOptions: [
          { id: "model", name: "model", type: "select" as const, currentValue: "selected", options: [{ name: "selected", value: "selected" }] },
          { id: "thinking_level", name: "thinking_level", type: "select" as const, currentValue: "low", options: [{ name: "low", value: "low" }, { name: "high", value: "high" }] },
        ],
      };
    }
    return { stopReason: "end_turn" as const };
  });
  t.mock.method(CliConnection.prototype, "notify", async () => {});

  const bridge = new Bridge(pi, driver);
  const sessionId = bridge.piContextAdapter.bind(SessionManager.inMemory(directory));
  const session = bridge.liveSessions.getOrCreate(sessionId);
  t.after(async () => {
    await bridge.liveSessions.disposeAll();
  });

  t.mock.method(BridgeIPC.prototype, "start", async () => {});
  t.mock.getter(BridgeIPC.prototype, "bridgeUri", () => "unix:///synthetic.sock");
  t.mock.method(BridgeIPC.prototype, "close", async () => {});

  return { bridge, sessionId, session, directory };
}

describe("fault injection and Pi native retry integration", () => {
  const retryablePreDispatchCases: {
    name: string;
    injectFailure: (t: TestContext, shouldFail: () => boolean) => void;
    expectedFirstError: RegExp;
  }[] = [
    {
      name: "process exit during startup triggers Pi retry and reconstructs runtime",
      injectFailure: (t, shouldFail) => {
        const original = CliConnection.prototype.start;
        t.mock.method(CliConnection.prototype, "start", async function (this: CliConnection, signal?: AbortSignal) {
          if (shouldFail()) throw new Error("ACP process closed (23)");
          return original.call(this, signal);
        });
      },
      expectedFirstError: /ACP connection error: ACP process closed \(23\)/,
    },
    {
      name: "transport closure during initialization triggers Pi retry and reconstructs runtime",
      injectFailure: (t, shouldFail) => {
        const original = CliConnection.prototype.start;
        t.mock.method(CliConnection.prototype, "start", async function (this: CliConnection, signal?: AbortSignal) {
          if (shouldFail()) throw new Error("ACP transport closed");
          return original.call(this, signal);
        });
      },
      expectedFirstError: /ACP connection error: ACP transport closed/,
    },
    {
      name: "request timeout during session initialization triggers Pi retry and reconstructs runtime",
      injectFailure: (t, shouldFail) => {
        const original = AcpSessionClient.prototype.prepare;
        t.mock.method(AcpSessionClient.prototype, "prepare", async function (this: AcpSessionClient, signal?: AbortSignal) {
          if (shouldFail()) throw new Error("ACP request timeout: session/new");
          return original.call(this, signal);
        });
      },
      expectedFirstError: /ACP request timeout: session\/new/,
    },
    {
      name: "connection failure before prompt dispatch triggers Pi retry and reconstructs runtime",
      injectFailure: (t, shouldFail) => {
        const original = CliRuntimeSession.prototype.submit;
        t.mock.method(CliRuntimeSession.prototype, "submit", async function (this: CliRuntimeSession, input: Parameters<CliRuntimeSession["submit"]>[0]) {
          if (shouldFail()) throw new Error("ACP runtime closed before input delivery");
          return original.call(this, input);
        });
      },
      expectedFirstError: /ACP connection error: ACP runtime closed before input delivery/,
    },
  ];

  for (const row of retryablePreDispatchCases) {
    test(`[cli] ${row.name}`, async (t) => {
      const { bridge, sessionId, session } = await createDriverFixture(t);
      t.mock.method(bridge, "getTools", () => []);
      let promptCalls = 0;
      t.mock.method(AcpSessionClient.prototype, "prompt", async () => {
        promptCalls++;
        return { stopReason: "end_turn" as const };
      });

      let attempts = 0;
      const scheduledErrors: string[] = [];
      row.injectFailure(t, () => attempts === 1);

      const context: Context = {
        tools: [],
        messages: [{ role: "user", content: "Hello", timestamp: 1 }],
      };

      const result = await retryAssistantCall(
        async () => {
          attempts++;
          return streamProvider(testModel, context, { sessionId }, bridge).result();
        },
        fastRetryPolicy,
        undefined,
        {
          onRetryScheduled: (_attempt, _maxAttempts, _delayMs, errorMessage) => {
            scheduledErrors.push(errorMessage);
          },
        },
      );

      assert.equal(attempts, 2);
      assert.equal(promptCalls, 1);
      assert.equal(scheduledErrors.length, 1);
      assert.match(scheduledErrors[0]!, row.expectedFirstError);
      assert.equal(result.stopReason, "stop");
      assert.equal(session.activeProcess?.isRunning, true);
    });
  }

  const nonRetryableAndUnknownCases: {
    name: string;
    injectFailure: (t: TestContext) => void;
    expectedStopReason: "error" | "aborted";
    expectedErrorPattern: RegExp;
  }[] = [
    {
      name: "authentication failure (-32000) is non-retryable and does not trigger Pi retry",
      injectFailure: (t) => {
        t.mock.method(AcpSessionClient.prototype, "prepare", async () => {
          throw new acp.RequestError(-32000, "Authentication required. Run /login to authenticate.");
        });
      },
      expectedStopReason: "error",
      expectedErrorPattern: /Authentication required/,
    },
    {
      name: "authentication failure wrapped in -32603 Internal error data.details is non-retryable",
      injectFailure: (t) => {
        t.mock.method(AcpSessionClient.prototype, "prompt", async () => {
          throw new acp.RequestError(-32603, "Internal error", { details: "Authentication required: invalid credentials" });
        });
      },
      expectedStopReason: "error",
      expectedErrorPattern: /Authentication required: invalid credentials/,
    },
    {
      name: "quota exceeded wrapped in -32603 Internal error data.details is non-retryable",
      injectFailure: (t) => {
        t.mock.method(AcpSessionClient.prototype, "prompt", async () => {
          throw new acp.RequestError(-32603, "Internal error", { details: "Quota exceeded for quota metric" });
        });
      },
      expectedStopReason: "error",
      expectedErrorPattern: /Quota exceeded for quota metric/,
    },
    {
      name: "connection failure during active prompt is classified as unknown and does not trigger Pi retry",
      injectFailure: (t) => {
        t.mock.method(AcpSessionClient.prototype, "prompt", async () => {
          throw new Error("ACP process closed (1)");
        });
      },
      expectedStopReason: "error",
      expectedErrorPattern: /ACP process closed \(1\)/,
    },
    {
      name: "timeout during active prompt is classified as unknown and uses safe non-retryable message",
      injectFailure: (t) => {
        t.mock.method(AcpSessionClient.prototype, "prompt", async () => {
          throw new Error("ACP request timeout: session/prompt");
        });
      },
      expectedStopReason: "error",
      expectedErrorPattern: /ACP turn failed with unknown execution outcome; automatic replay disabled/,
    },
  ];

  for (const row of nonRetryableAndUnknownCases) {
    test(`[cli] ${row.name}`, async (t) => {
      const { bridge, sessionId, session } = await createDriverFixture(t);
      t.mock.method(bridge, "getTools", () => []);
      row.injectFailure(t);

      let attempts = 0;
      const context: Context = {
        tools: [],
        messages: [{ role: "user", content: "Hello", timestamp: 1 }],
      };

      const result = await retryAssistantCall(
        async () => {
          attempts++;
          return streamProvider(testModel, context, { sessionId }, bridge).result();
        },
        fastRetryPolicy,
        undefined,
      );

      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(attempts, 1, "Non-retryable or unknown failure must not trigger Pi retry");
      assert.equal(result.stopReason, row.expectedStopReason);
      assert.match(result.errorMessage ?? "", row.expectedErrorPattern);
      assert.equal(isRetryableAssistantError(result), false);
      assert.equal(session.activeProcess, null);
      assert.equal(session.activeMcpServer, null);
    });
  }

  test("[cli] user cancellation aborts cleanly without triggering Pi retry", async (t) => {
    const { bridge, sessionId, session } = await createDriverFixture(t);
    t.mock.method(bridge, "getTools", () => []);
    const controller = new AbortController();
    let rejectPending!: (error: Error) => void;
    const originalCancel = AcpSessionClient.prototype.cancel;
    t.mock.method(AcpSessionClient.prototype, "cancel", async function (this: AcpSessionClient) {
      try { await originalCancel.call(this); }
      finally { rejectPending?.(new Error("cancelled")); }
    });
    t.mock.method(AcpSessionClient.prototype, "prompt", async () => {
      setImmediate(() => controller.abort(new Error("user cancelled")));
      return new Promise((_resolve, reject) => {
        rejectPending = reject;
      });
    });

    let attempts = 0;
    const context: Context = {
      tools: [],
      messages: [{ role: "user", content: "Cancel me", timestamp: 1 }],
    };

    const result = await retryAssistantCall(
      async () => {
        attempts++;
        return streamProvider(testModel, context, { sessionId, signal: controller.signal }, bridge).result();
      },
      fastRetryPolicy,
      controller.signal,
    );

    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(attempts, 1);
    assert.equal(result.stopReason, "aborted");
    assert.equal(isRetryableAssistantError(result), false);
    assert.equal(session.activeProcess, null);
  });

  test("[cli] failure after completed MCP tool call is unknown, prevents duplicate tool execution, and reconstructs context on next turn", async (t) => {
    const { bridge, sessionId, session } = await createDriverFixture(t);
    const tools = [{ name: "read", description: "Read file", parameters: { type: "object", properties: {} } }];
    const gateway = new CapabilityGateway(tools, session.resources);
    t.after(() => gateway.cancelPendingCalls("cleanup"));
    t.mock.method(bridge, "getTools", () => tools);
    t.mock.getter(BridgeIPC.prototype, "hasPendingCalls", () => gateway.hasPendingCalls);
    t.mock.method(BridgeIPC.prototype, "setToolCallHandler", (handler: Parameters<BridgeIPC["setToolCallHandler"]>[0]) => gateway.setToolCallHandler(handler));
    t.mock.method(BridgeIPC.prototype, "resolveToolResults", (messages: Context["messages"], appendix?: string) => gateway.resolveToolResults(messages, appendix));
    t.mock.method(BridgeIPC.prototype, "close", async () => { gateway.cancelPendingCalls("closed"); });

    let toolCallCount = 0;
    const receivedPrompts: acp.ContentBlock[][] = [];
    t.mock.method(AcpSessionClient.prototype, "prompt", async function (content: acp.ContentBlock[]) {
      receivedPrompts.push(content);
      if (receivedPrompts.length === 1) {
        toolCallCount++;
        await gateway.call("read", { path: "important.txt" });
        throw new acp.RequestError(-32603, "Internal error", { details: "503 Service Unavailable: upstream connection lost" });
      }
      return { stopReason: "end_turn" as const };
    });

    const initialContext: Context = {
      tools,
      messages: [{ role: "user", content: "Read important.txt", timestamp: 1 }],
    };

    const firstTurn = await streamProvider(testModel, initialContext, { sessionId }, bridge).result();
    assert.equal(firstTurn.stopReason, "toolUse");
    assert.equal(toolCallCount, 1);
    const firstRuntime = session.activeProcess;
    assert.ok(firstRuntime);

    const toolCall = firstTurn.content.find((part) => part.type === "toolCall");
    assert.ok(toolCall?.type === "toolCall");
    const toolResult = {
      role: "toolResult" as const,
      toolCallId: toolCall.id,
      toolName: "read",
      content: [{ type: "text" as const, text: "FILE_CONTENT_123" }],
      isError: false,
      timestamp: 2,
    };
    const continuationContext: Context = {
      tools,
      messages: [...initialContext.messages, firstTurn, toolResult],
    };

    let continuationAttempts = 0;
    const scheduled: string[] = [];
    const secondTurn = await retryAssistantCall(
      async () => {
        continuationAttempts++;
        return streamProvider(testModel, continuationContext, { sessionId }, bridge).result();
      },
      fastRetryPolicy,
      undefined,
      {
        onRetryScheduled: (_a, _m, _d, err) => {
          scheduled.push(err);
        },
      },
    );

    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(continuationAttempts, 1, `Failure after tool execution must not be retried by Pi (scheduled=${JSON.stringify(scheduled)}, error=${secondTurn.errorMessage})`);
    assert.equal(toolCallCount, 1, "No duplicate tool execution may occur");
    assert.equal(secondTurn.stopReason, "error");
    assert.match(secondTurn.errorMessage ?? "", /execution outcome unknown after tool activity; automatic replay disabled/);
    assert.equal(isRetryableAssistantError(secondTurn), false);
    assert.equal(session.activeProcess, null, "Failed runtime must be disposed and invalidated");
    assert.equal(await bridge.runtimeSessionStore.get(sessionId, bridge.driver.sessionVersion), undefined);

    const recoveryContext: Context = {
      tools,
      messages: [
        ...continuationContext.messages,
        { role: "user", content: "Continue after the error", timestamp: 3 },
      ],
    };

    const thirdTurn = await streamProvider(testModel, recoveryContext, { sessionId }, bridge).result();
    assert.equal(thirdTurn.stopReason, "stop");
    assert.ok(session.activeProcess);
    assert.notEqual(session.activeProcess, firstRuntime, "Failed runtime must not be reused");
    assert.equal(receivedPrompts.length, 2);
    const reconstructedPrompt = JSON.stringify(receivedPrompts[1]);
    assert.ok(reconstructedPrompt.includes("Read important.txt"), "Reconstructed context must include prior user prompt");
    assert.ok(reconstructedPrompt.includes("Continue after the error"), "Reconstructed context must include new user prompt");
  });
});
