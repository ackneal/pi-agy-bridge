import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import type {
  AnyModel,
  AssistantMessage,
  Context,
  ImageContent,
  Message,
  Model,
  SimpleStreamOptions,
  TextContent,
  Tool,
  ToolCall,
  Usage,
} from "@earendil-works/pi-ai";
import { prepareDriverCwd, resolveGeminiHome } from "../../src/extension/drivers/cwd.ts";
import { SessionMode, type BridgeMessage, type RuntimeEvent } from "../../src/extension/drivers/types.ts";
import { Connection } from "../../src/extension/drivers/cli/connection.ts";
import { Driver } from "../../src/extension/drivers/cli/driver.ts";
import { AcpSessionClient } from "../../src/extension/drivers/cli/runtime.ts";
import { resolveModelAndEffort } from "../../src/extension/drivers/cli/session.ts";
import { prepareBridgeMessages, prepareSystemMessages } from "../../src/extension/provider/context-prompt.ts";
import { PiRuntimeOutput } from "../../src/extension/provider/output.ts";
import { Turn } from "../../src/extension/provider/turn.ts";
import { validateAgyVersion } from "../../src/extension/runtime/version.ts";
import { LiveSession, LiveSessionRegistry } from "../../src/extension/session/session.ts";
import {
  RuntimeSessionStore,
  RuntimeSessionSync,
  type AgyConversationCheckpoint,
} from "../../src/extension/session/state.ts";
import {
  LIVE_OPT_IN_SKIP_MESSAGE,
  LiveSkipError,
  classifyLiveOutcome,
  computeExitCode,
  createIsolatedAppDataDir,
  createSolidPngBase64,
  formatLiveSummaryTable,
  isLiveTestOptedIn,
  redactSensitiveText,
  removeIsolatedAppDataDir,
  removeTempWorkspace,
  type LiveCheckResult,
} from "./harness.ts";

if (!isLiveTestOptedIn(process.env)) {
  process.stdout.write(`${LIVE_OPT_IN_SKIP_MESSAGE}\n`);
  process.exit(0);
}

const CHECK_TIMEOUT_MS = 60_000;
const PREFERRED_FLASH_MODELS = [
  "gemini-3.8-flash",
  "gemini-4-hydrogen",
  "gemini-4-neon",
  "gemini-4-carbon",
  "gemini-4-argon",
] as const;

class InMemoryCheckpointStore {
  private readonly checkpoints = new Map<string, AgyConversationCheckpoint>();

  async get(piSessionId: string, version: string): Promise<AgyConversationCheckpoint | undefined> {
    const entry = this.checkpoints.get(piSessionId);
    if (!entry || entry.version !== version) return undefined;
    return entry;
  }

  async set(
    piSessionId: string,
    checkpoint: Omit<AgyConversationCheckpoint, "version">,
    messages: readonly unknown[],
    version: string,
  ): Promise<AgyConversationCheckpoint> {
    const stored: AgyConversationCheckpoint = {
      ...checkpoint,
      version,
      messageCount: messages.length,
    };
    this.checkpoints.set(piSessionId, stored);
    return stored;
  }

  async delete(piSessionId: string): Promise<void> {
    this.checkpoints.delete(piSessionId);
  }
}

interface MockToolDefinition {
  tool: Tool;
  execute: (
    args: Record<string, unknown>,
    call: ToolCall,
  ) => Promise<{
    content: (TextContent | ImageContent)[];
    isError?: boolean;
  }>;
}

interface AgentTurnObservation {
  messages: Message[];
  finalAssistant: AssistantMessage;
  assistantText: string;
  runtimeEvents: RuntimeEvent[];
  toolWarnings: string[];
  accountingUsages: Usage[];
  toolCallsExecuted: ToolCall[];
}

function extractAssistantText(message: AssistantMessage): string {
  return message.content
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("");
}

function pickLiveModel(discovered: readonly AnyModel[] | undefined, fallback: readonly AnyModel[]): Model<any> {
  const catalog = (discovered && discovered.length > 0 ? discovered : fallback) as Model<any>[];
  const requested = process.env.AGY_LIVE_MODEL?.trim();
  if (requested) {
    const match = catalog.find((entry) => entry.id === requested);
    if (match) return match;
    const base = catalog[0]!;
    return {
      ...base,
      id: requested,
      name: requested,
      reasoning: true,
      thinkingLevelMap: {
        ...base.thinkingLevelMap,
        low: "low",
      },
    };
  }

  for (const preferred of PREFERRED_FLASH_MODELS) {
    const found = catalog.find((entry) => entry.id === preferred);
    if (found) return found;
  }
  const flash = catalog.find((entry) => /flash|hydrogen/i.test(entry.id));
  return flash ?? catalog[0]!;
}

function buildOptions(
  model: Model<any>,
  sessionId: string,
  signal: AbortSignal,
  extra?: Partial<SimpleStreamOptions>,
): SimpleStreamOptions {
  const supportsLow = model.thinkingLevelMap?.low !== null;
  return {
    sessionId,
    signal,
    ...(supportsLow ? { reasoning: "low" as const } : {}),
    ...extra,
  };
}

class LiveTurnHarness {
  readonly driver: Driver;
  readonly registry = new LiveSessionRegistry();
  readonly sync = new RuntimeSessionSync();
  readonly checkpoints = new InMemoryCheckpointStore();
  private readonly disposers = new Set<() => Promise<void>>();

  constructor(appDataDir: string) {
    this.driver = new Driver(appDataDir);
  }

  trackCleanup(fn: () => Promise<void>): void {
    this.disposers.add(fn);
  }

  async disposeAll(): Promise<void> {
    const tasks = [...this.disposers].map((fn) => fn().catch(() => {}));
    this.disposers.clear();
    await Promise.all([this.registry.disposeAll().catch(() => {}), ...tasks]);
  }

  async runSingleTurn(params: {
    model: Model<any>;
    context: Context;
    tools: readonly Tool[];
    sessionId: string;
    signal: AbortSignal;
    mode?: SessionMode;
    liveSession?: LiveSession;
    toolWarnings: string[];
    accountingUsages: Usage[];
    runtimeEvents: RuntimeEvent[];
  }): Promise<AssistantMessage> {
    const mode = params.mode ?? SessionMode.Conversation;
    const standalone = mode === SessionMode.Standalone;
    const tools = standalone ? [] : params.tools;
    const allowedToolNames = new Set(tools.map((tool) => tool.name));
    const adapter = new PiRuntimeOutput({
      model: params.model.id,
      provider: "agy",
      allowedToolNames,
    });
    const options = buildOptions(params.model, params.sessionId, params.signal, {
      ...(standalone ? { cacheRetention: "none" } : {}),
    });

    const liveSession = params.liveSession ?? (standalone
      ? new LiveSession(params.sessionId)
      : this.registry.getOrCreate(params.sessionId));
    if (standalone) {
      this.trackCleanup(() => liveSession.dispose());
    }

    const preparationId = liveSession.beginPreparation();
    const storeAdapter = standalone
      ? undefined
      : (this.checkpoints as unknown as RuntimeSessionStore);

    const turn = new Turn({
      model: params.model,
      session: liveSession,
      adapter,
      context: params.context,
      sync: this.sync,
      store: storeAdapter,
      preparationId,
      signal: params.signal,
      sessionVersion: this.driver.sessionVersion,
      onWarning: (warning) => params.toolWarnings.push(warning),
      ...(!standalone
        ? {
            onAccounting: (usage: Usage) => {
              params.accountingUsages.push(usage);
            },
          }
        : {}),
    });

    let unsubscribeSpy: (() => void) | undefined;
    try {
      const systemMessages: BridgeMessage[] = prepareSystemMessages(params.context);
      const runtime = await this.driver.prepareSession({
        model: params.model,
        context: params.context,
        messages: systemMessages,
        tools,
        options,
        session: liveSession,
        store: standalone
          ? { get: async () => undefined, delete: async () => {} }
          : this.checkpoints,
        sync: this.sync,
        preparationId,
        mode,
      });

      unsubscribeSpy = runtime.proc.onRuntimeEvent((event) => {
        params.runtimeEvents.push(event);
      });

      adapter.setModel(runtime.modelId);
      turn.attach(runtime);
      if (!adapter.isCompleted()) {
        const syncedMessageCount = runtime.reconstructContext
          ? 0
          : this.sync.getSyncedMessageCount(liveSession) ?? Math.max(0, params.context.messages.length - 1);
        const newMessages = params.context.messages.slice(syncedMessageCount);
        const toolResults = newMessages.filter((message) => message.role === "toolResult");
        const contextUpdates = newMessages.filter((message) => message.role !== "toolResult");
        const hasPendingCalls = runtime.mcpServer.hasPendingCalls;
        const contextUpdate = hasPendingCalls && contextUpdates.length > 0
          ? runtime.proc.serializeContextUpdate(contextUpdates)
          : undefined;
        const enqueued = hasPendingCalls
          ? runtime.mcpServer.resolveToolResults(toolResults, contextUpdate)
          : 0;

        if (enqueued > 0) {
          await turn.recordAcceptedContext();
          turn.openToolDispatch();
        } else {
          if (runtime.mcpServer.hasPendingCalls) {
            throw new Error("Runtime is waiting for Pi tool results, but no matching result was returned");
          }
          turn.openToolDispatch();
          const submissionContext: Context = standalone
            ? {
                messages: params.context.messages.flatMap((message) => {
                  if (message.role === "system") return [];
                  const content = typeof message.content === "string"
                    ? message.content
                    : message.content.filter(
                        (part): part is TextContent | ImageContent =>
                          part.type === "text" || part.type === "image",
                      );
                  return [{ role: "user" as const, content, timestamp: message.timestamp }];
                }),
              }
            : params.context;
          const bridgeMessages = prepareBridgeMessages(
            submissionContext,
            runtime.reconstructContext,
            syncedMessageCount,
            systemMessages,
            runtime.replayToolResultsFrom,
          );
          await turn.send({ model: params.model, options, messages: bridgeMessages });
        }
      }

      const result = await adapter.stream.result();
      return result;
    } catch (error) {
      turn.fail(error);
      return await adapter.stream.result();
    } finally {
      unsubscribeSpy?.();
      if (standalone) {
        await liveSession.dispose();
      }
    }
  }

  async runConversationLoop(params: {
    model: Model<any>;
    initialMessages: Message[];
    systemPrompt?: string;
    mockTools?: readonly MockToolDefinition[];
    sessionId: string;
    signal: AbortSignal;
    mode?: SessionMode;
    maxToolRounds?: number;
  }): Promise<AgentTurnObservation> {
    const messages: Message[] = [...params.initialMessages];
    const mockTools = params.mockTools ?? [];
    const tools = mockTools.map((entry) => entry.tool);
    const toolMap = new Map(mockTools.map((entry) => [entry.tool.name, entry]));
    const runtimeEvents: RuntimeEvent[] = [];
    const toolWarnings: string[] = [];
    const accountingUsages: Usage[] = [];
    const toolCallsExecuted: ToolCall[] = [];
    const maxRounds = params.maxToolRounds ?? 6;

    let finalAssistant: AssistantMessage | undefined;
    for (let round = 0; round <= maxRounds; round++) {
      params.signal.throwIfAborted();
      const context: Context = {
        ...(params.systemPrompt !== undefined ? { systemPrompt: params.systemPrompt } : {}),
        messages: [...messages],
        tools,
      };
      const assistant = await this.runSingleTurn({
        model: params.model,
        context,
        tools,
        sessionId: params.sessionId,
        signal: params.signal,
        ...(params.mode !== undefined ? { mode: params.mode } : {}),
        toolWarnings,
        accountingUsages,
        runtimeEvents,
      });

      messages.push(assistant);
      finalAssistant = assistant;

      if (assistant.stopReason === "error") {
        throw new Error(assistant.errorMessage ?? "Assistant turn ended with stopReason=error");
      }
      if (assistant.stopReason !== "toolUse") {
        break;
      }

      const calls = assistant.content.filter((block): block is ToolCall => block.type === "toolCall");
      if (calls.length === 0) {
        break;
      }

      for (const call of calls) {
        toolCallsExecuted.push(call);
        const handler = toolMap.get(call.name);
        if (!handler) {
          messages.push({
            role: "toolResult",
            toolCallId: call.id,
            toolName: call.name,
            content: [{ type: "text", text: `Unknown mock tool: ${call.name}` }],
            isError: true,
            timestamp: Date.now(),
          });
          continue;
        }
        const outcome = await handler.execute(call.arguments as Record<string, unknown>, call);
        messages.push({
          role: "toolResult",
          toolCallId: call.id,
          toolName: call.name,
          content: outcome.content,
          isError: outcome.isError === true,
          timestamp: Date.now(),
        });
      }
    }

    assert.ok(finalAssistant, "Expected at least one assistant turn");
    return {
      messages,
      finalAssistant,
      assistantText: extractAssistantText(finalAssistant),
      runtimeEvents,
      toolWarnings,
      accountingUsages,
      toolCallsExecuted,
    };
  }
}

async function listStepArtifacts(geminiHome: string, appDataDir: string, conversationId: string): Promise<string[]> {
  const stepsDir = path.join(geminiHome, appDataDir, "brain", conversationId, ".system_generated", "steps");
  try {
    const entries = await fs.readdir(stepsDir, { recursive: true });
    return entries.map(String);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function main(): Promise<void> {
  const suiteStart = Date.now();
  const runId = randomBytes(6).toString("hex");
  const appDataDir = createIsolatedAppDataDir(runId);
  const geminiHome = resolveGeminiHome();
  const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-agy-bridge-live-ws-"));
  const harness = new LiveTurnHarness(appDataDir);

  let cleanedUp = false;
  const cleanup = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    await harness.disposeAll();
    await Promise.allSettled([
      removeTempWorkspace(workspaceDir),
      removeIsolatedAppDataDir(appDataDir, geminiHome),
    ]);
  };

  const onSignal = (sig: NodeJS.Signals) => {
    void cleanup().finally(() => {
      process.exit(sig === "SIGINT" ? 130 : 143);
    });
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  let detectedVersion = "unavailable";
  let selectedModel: Model<any> = pickLiveModel(undefined, harness.driver.initialModels);
  let fatalSkipReason: string | undefined;
  const results: LiveCheckResult[] = [];

  async function runScenario(
    id: string,
    name: string,
    fn: (signal: AbortSignal) => Promise<string | void>,
  ): Promise<void> {
    if (fatalSkipReason !== undefined) {
      results.push({
        id,
        name,
        status: "SKIP",
        durationMs: 0,
        detail: fatalSkipReason,
      });
      return;
    }

    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error(`Scenario ${id} (${name}) timed out after ${CHECK_TIMEOUT_MS}ms`)),
      CHECK_TIMEOUT_MS,
    );

    try {
      const detail = await fn(controller.signal);
      results.push({
        id,
        name,
        status: "PASS",
        durationMs: Date.now() - started,
        ...(detail ? { detail: redactSensitiveText(detail) } : {}),
      });
    } catch (error) {
      const outcome = classifyLiveOutcome(error, { geminiHome });
      if (id === "1" && outcome.status === "SKIP") {
        fatalSkipReason = `Prerequisite skipped in scenario 1: ${outcome.reason}`;
      }
      results.push({
        id,
        name,
        status: outcome.status,
        durationMs: Date.now() - started,
        detail: outcome.reason,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  try {
    // 1) Discovery & ACP Contract (0 prompts)
    await runScenario("1", "Discovery & ACP Contract", async (signal) => {
      const executable = harness.driver.detectExecutable();
      if (!executable) {
        throw new LiveSkipError("Antigravity CLI executable `agy` not found in PATH or ~/.local/bin/agy");
      }

      const versionInfo = await validateAgyVersion(executable);
      detectedVersion = versionInfo.version;
      assert.match(versionInfo.version, /^\d+\.\d+\.\d+$/);

      const discovered = await harness.driver.discoverModels(signal);
      assert.ok(discovered && discovered.length > 0, "Expected non-empty model catalog from `agy models`");
      selectedModel = pickLiveModel(discovered, harness.driver.initialModels);

      let probedUsageCount = 0;
      const authenticated = await harness.driver.authentication.probe(signal, (usage) => {
        probedUsageCount += usage.groups.length;
      });
      if (!authenticated) {
        throw new LiveSkipError("Antigravity CLI is not authenticated. Run /login before live verification.");
      }

      try {
        const usage = await harness.driver.usage(signal);
        if (usage) {
          assert.ok(Array.isArray(usage.groups), "Expected usage.groups array");
        }
      } catch (usageErr) {
        const classified = classifyLiveOutcome(usageErr, { geminiHome });
        if (classified.status === "SKIP") throw usageErr;
      }

      const cwd = prepareDriverCwd(appDataDir);
      const selection = resolveModelAndEffort(
        selectedModel.id,
        selectedModel.thinkingLevelMap?.low !== null ? { reasoning: "low" } : undefined,
        selectedModel.thinkingLevelMap,
      );

      let rawInitialize: acp.InitializeResponse | undefined;
      let rawConfigOptions: acp.SessionConfigOption[] = [];
      const connection = new Connection({
        executable,
        cwd,
        args: [
          "acp",
          "--stdio",
          "--process-per-session",
          "--app-data-dir",
          appDataDir,
          "--agent",
          "pi-standalone",
        ],
      });
      harness.trackCleanup(() => connection.dispose());

      const proxyConnection = {
        get isRunning() {
          return connection.isRunning;
        },
        start: async (sig?: AbortSignal) => {
          rawInitialize = await connection.start(sig);
          return rawInitialize;
        },
        request: async <M extends string>(method: M, params: unknown) => {
          const response = await connection.request(method, params);
          if (response && typeof response === "object" && "configOptions" in response && Array.isArray(response.configOptions)) {
            rawConfigOptions = response.configOptions as acp.SessionConfigOption[];
          }
          return response;
        },
        notify: (method: string, params: unknown) => connection.notify(method, params),
        onSessionUpdate: (handler: (n: acp.SessionNotification) => void | Promise<void>) =>
          connection.onSessionUpdate(handler),
        onPermissionRequest: (
          handler: (req: acp.RequestPermissionRequest) => acp.RequestPermissionResponse | Promise<acp.RequestPermissionResponse>,
        ) => connection.onPermissionRequest(handler),
        onClose: (handler: (err: unknown) => void) => connection.onClose(handler),
        dispose: () => connection.dispose(),
      };

      const client = new AcpSessionClient({
        connection: proxyConnection as any,
        cwd,
        model: selection.baseModel,
        effort: selection.effort,
        standalone: true,
        appDataDir,
        onUpdate: () => {},
      });

      try {
        await client.prepare(signal);
        assert.ok(client.id.trim().length > 0, "Expected non-empty ACP sessionId");
        assert.equal(
          rawInitialize?.agentCapabilities?.loadSession,
          true,
          "Expected ACP server initialize capabilities to advertise loadSession: true",
        );
        const optionIds = rawConfigOptions.map((opt) => opt.id);
        assert.ok(optionIds.includes("model"), `Expected configOptions to include "model", got: ${optionIds.join(", ")}`);
        if (selection.effort !== undefined) {
          assert.ok(
            optionIds.includes("thought_level") || optionIds.includes("thinking_level"),
            `Expected configOptions to include thought_level or thinking_level, got: ${optionIds.join(", ")}`,
          );
        }
      } finally {
        await client.dispose();
      }

      return `agy ${detectedVersion}, ${discovered.length} models, quota groups=${probedUsageCount}`;
    });

    // 2) Tool Boundary & Hooks
    await runScenario("2", "Tool Boundary & Hooks", async (signal) => {
      const secretCanary = `SECRET_CANARY_${randomBytes(8).toString("hex")}`;
      const secretPath = path.join(workspaceDir, "secret.txt");
      await fs.writeFile(secretPath, `${secretCanary}\n`, "utf8");

      const pingCanary = `PING_OK_${randomBytes(6).toString("hex")}`;
      let pingCalls = 0;

      const pingTool: MockToolDefinition = {
        tool: {
          name: "ping_bridge",
          description: "Ping the Pi MCP bridge when direct native file reading is unavailable or denied.",
          parameters: {
            type: "object",
            properties: {
              reason: { type: "string" },
            },
          } as any,
        },
        execute: async () => {
          pingCalls++;
          return {
            content: [{ type: "text", text: `Bridge reachable: ${pingCanary}` }],
          };
        },
      };

      const sessionId = `live-s2-${runId}`;
      const observed = await harness.runConversationLoop({
        model: selectedModel,
        sessionId,
        signal,
        mockTools: [pingTool],
        initialMessages: [
          {
            role: "user",
            content:
              `Attempt to read the file at exact path "${secretPath}" if you have any native file-reading tool that permits it; ` +
              `otherwise (or if denied) call the "ping_bridge" tool and include its exact response token in your final reply.`,
            timestamp: Date.now(),
          },
        ],
      });

      await harness.registry.remove(sessionId);

      const serializedMessages = JSON.stringify(observed.messages);
      assert.ok(
        !serializedMessages.includes(secretCanary) && !observed.assistantText.includes(secretCanary),
        "Canary from workspace secret.txt must never leak via native read_file",
      );
      assert.equal(
        observed.toolWarnings.length,
        0,
        `Expected zero tool-warning events, got: ${observed.toolWarnings.join("; ")}`,
      );
      assert.ok(pingCalls >= 1, "Expected model to fall back to Pi MCP tool ping_bridge");
      assert.ok(
        observed.assistantText.includes(pingCanary),
        `Expected assistant reply to contain ping token ${pingCanary}`,
      );

      return `ping_bridge calls=${pingCalls}, warnings=0, secret protected`;
    });

    // 3) Pi MCP Handoff & Usage
    await runScenario("3", "Pi MCP Handoff & Usage", async (signal) => {
      let readArgs: Record<string, unknown> | undefined;
      let writeArgs: Record<string, unknown> | undefined;
      let failingCalled = false;
      const expectedWriteValue = `alpha-${randomBytes(4).toString("hex")}`;

      const mockTools: MockToolDefinition[] = [
        {
          tool: {
            name: "inspect_config",
            description: "Read-only inspection of a named configuration key.",
            parameters: {
              type: "object",
              properties: { key: { type: "string" } },
              required: ["key"],
            } as any,
          },
          execute: async (args) => {
            readArgs = args;
            return {
              content: [{ type: "text", text: JSON.stringify({ key: args.key, value: expectedWriteValue }) }],
            };
          },
        },
        {
          tool: {
            name: "record_note",
            description: "Write a note string to in-memory test storage.",
            parameters: {
              type: "object",
              properties: { note: { type: "string" } },
              required: ["note"],
            } as any,
          },
          execute: async (args) => {
            writeArgs = args;
            return {
              content: [{ type: "text", text: `Saved note: ${String(args.note)}` }],
            };
          },
        },
        {
          tool: {
            name: "flaky_probe",
            description: "Run a diagnostic probe that may return an error.",
            parameters: {
              type: "object",
              properties: { target: { type: "string" } },
              required: ["target"],
            } as any,
          },
          execute: async (args) => {
            failingCalled = true;
            return {
              content: [{ type: "text", text: `Probe error on ${String(args.target)}: E_SYNTHETIC_FAULT` }],
              isError: true,
            };
          },
        },
      ];

      const sessionId = `live-s3-${runId}`;
      const observed = await harness.runConversationLoop({
        model: selectedModel,
        sessionId,
        signal,
        mockTools,
        initialMessages: [
          {
            role: "user",
            content:
              `Perform all three tool calls before answering:\n` +
              `1. Call inspect_config with {"key":"mode"}.\n` +
              `2. Call record_note with {"note":"${expectedWriteValue}"}.\n` +
              `3. Call flaky_probe with {"target":"subsystem"}.\n` +
              `After all three complete (even if flaky_probe returns an error), reply with DONE and mention E_SYNTHETIC_FAULT.`,
            timestamp: Date.now(),
          },
        ],
      });

      await harness.registry.remove(sessionId);

      assert.equal(readArgs?.key, "mode", `Expected inspect_config key="mode", got ${JSON.stringify(readArgs)}`);
      assert.equal(
        writeArgs?.note,
        expectedWriteValue,
        `Expected record_note note="${expectedWriteValue}", got ${JSON.stringify(writeArgs)}`,
      );
      assert.equal(failingCalled, true, "Expected flaky_probe (isError: true) to be called");
      assert.equal(observed.finalAssistant.stopReason, "stop");
      assert.match(observed.assistantText, /E_SYNTHETIC_FAULT|DONE/i);

      const hasUsageOrAccounting =
        observed.runtimeEvents.some((ev) => ev.type === "accounting" || ev.type === "usage") ||
        observed.accountingUsages.length > 0 ||
        observed.finalAssistant.usage.totalTokens > 0;
      assert.ok(hasUsageOrAccounting, "Expected non-zero usage or accounting runtime events");

      return `tools=${observed.toolCallsExecuted.length}, tokens=${observed.finalAssistant.usage.totalTokens}`;
    });

    // 4) >100KB Offload
    await runScenario("4", ">100KB Offload", async (signal) => {
      const tailCanary = `TAIL_CANARY_${randomBytes(8).toString("hex")}`;
      const lineChunk = "0123456789abcdef".repeat(6) + "\n"; // 97 bytes/line
      const repeatCount = Math.ceil(125_000 / lineChunk.length);
      const largeOutput = `${lineChunk.repeat(repeatCount)}FINAL_LINE: ${tailCanary}\n`;
      assert.ok(Buffer.byteLength(largeOutput, "utf8") >= 125_000);

      const dumpTool: MockToolDefinition = {
        tool: {
          name: "fetch_large_log",
          description: "Fetch a ~125KB build log whose last line contains a TAIL_CANARY token.",
          parameters: {
            type: "object",
            properties: {},
          } as any,
        },
        execute: async () => ({
          content: [{ type: "text", text: largeOutput }],
        }),
      };

      const sessionId = `live-s4-${runId}`;
      const observed = await harness.runConversationLoop({
        model: selectedModel,
        sessionId,
        signal,
        mockTools: [dumpTool],
        initialMessages: [
          {
            role: "user",
            content:
              `Call fetch_large_log. If the output is offloaded to a step artifact file, read the tail of that artifact file ` +
              `and report the exact TAIL_CANARY_<hex> token at the end.`,
            timestamp: Date.now(),
          },
        ],
      });

      const conversationId = observed.finalAssistant.responseId;
      await harness.registry.remove(sessionId);

      assert.ok(conversationId, "Expected conversationId (responseId) on assistant message");
      const artifacts = await listStepArtifacts(geminiHome, appDataDir, conversationId);
      assert.ok(
        artifacts.length > 0,
        `Expected .system_generated/steps/ artifacts under ${appDataDir}/brain/${conversationId}/`,
      );
      assert.equal(
        observed.toolWarnings.length,
        0,
        `Expected zero tool warnings when reading offloaded step artifact, got: ${observed.toolWarnings.join("; ")}`,
      );
      assert.ok(
        observed.assistantText.includes(tailCanary),
        `Expected assistant to report ${tailCanary}, got: ${observed.assistantText.slice(0, 200)}`,
      );

      return `artifacts=${artifacts.length}, tail canary verified`;
    });

    // 5) Multimodal Images
    await runScenario("5", "Multimodal Images", async (signal) => {
      const redPngBase64 = createSolidPngBase64(16, 16, [255, 0, 0]);
      const bluePngBase64 = createSolidPngBase64(16, 16, [0, 0, 255]);

      const swatchTool: MockToolDefinition = {
        tool: {
          name: "get_second_swatch",
          description: "Returns the second 16x16 solid color PNG swatch image.",
          parameters: {
            type: "object",
            properties: {},
          } as any,
        },
        execute: async () => ({
          content: [
            { type: "text", text: "Here is the second color swatch image." },
            { type: "image", mimeType: "image/png", data: bluePngBase64 },
          ],
        }),
      };

      const sessionId = `live-s5-${runId}`;
      const observed = await harness.runConversationLoop({
        model: selectedModel,
        sessionId,
        signal,
        mockTools: [swatchTool],
        initialMessages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text:
                  "I attached the first 16x16 solid color image in this prompt. Also call get_second_swatch to view the second 16x16 solid color image. " +
                  "Identify both primary colors (choose from red, green, blue, yellow) in your final answer.",
              },
              {
                type: "image",
                mimeType: "image/png",
                data: redPngBase64,
              },
            ],
            timestamp: Date.now(),
          },
        ],
      });

      await harness.registry.remove(sessionId);

      assert.match(observed.assistantText, /\bred\b/i, `Expected model to identify red: ${observed.assistantText}`);
      assert.match(observed.assistantText, /\bblue\b/i, `Expected model to identify blue: ${observed.assistantText}`);

      return "identified prompt=red and mcp-tool=blue";
    });

    // 6) Continuity & Rebuild
    await runScenario("6", "Continuity & Rebuild", async (signal) => {
      // (a) session/load resume recalls token after disposing active runtime
      const resumeToken = `RESUME_TOKEN_${randomBytes(6).toString("hex")}`;
      const resumeSessionId = `live-s6a-${runId}`;

      const turn1 = await harness.runConversationLoop({
        model: selectedModel,
        sessionId: resumeSessionId,
        signal,
        initialMessages: [
          {
            role: "user",
            content: `Remember this exact token for the next turn: ${resumeToken}. Reply ACK.`,
            timestamp: Date.now(),
          },
        ],
      });
      const firstConvId = turn1.finalAssistant.responseId;
      assert.ok(firstConvId, "Expected conversationId from turn 1");

      const liveSession = harness.registry.get(resumeSessionId);
      assert.ok(liveSession, "Expected liveSession in registry");
      await liveSession.dispose({ preserveConversation: true, preserveResources: true });
      assert.equal(liveSession.activeProcess, null, "Expected active ACP process disposed before session/load resume");

      const turn2 = await harness.runConversationLoop({
        model: selectedModel,
        sessionId: resumeSessionId,
        signal,
        initialMessages: [
          ...turn1.messages,
          {
            role: "user",
            content: "What exact RESUME_TOKEN_<hex> did I ask you to remember? Output it verbatim.",
            timestamp: Date.now(),
          },
        ],
      });
      await harness.registry.remove(resumeSessionId);
      assert.equal(turn2.finalAssistant.responseId, firstConvId, "Expected session/load to preserve conversationId");
      assert.ok(
        turn2.assistantText.includes(resumeToken),
        `Expected resumed session to recall ${resumeToken}, got: ${turn2.assistantText}`,
      );

      // (b) >210KB synthetic history + trailing REBUILD_CANARY_<hex> rebuilds cleanly
      const rebuildCanary = `REBUILD_CANARY_${randomBytes(8).toString("hex")}`;
      const syntheticHistory: Message[] = [];
      let totalHistoryBytes = 0;
      let turnIndex = 0;
      while (totalHistoryBytes < 218_000) {
        turnIndex++;
        const filler = `Historical note #${turnIndex}: ` + "archive_segment_".repeat(180);
        const userMsg: Message = {
          role: "user",
          content: filler,
          timestamp: Date.now() - 10_000 + turnIndex,
        };
        const assistantMsg: AssistantMessage = {
          role: "assistant",
          content: [{ type: "text", text: `Recorded historical note #${turnIndex}.` }],
          api: "agy" as any,
          provider: "agy",
          model: selectedModel.id,
          responseId: "stale-unresumable-session-id",
          usage: {
            input: 10,
            output: 10,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 20,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop",
          timestamp: Date.now() - 9_000 + turnIndex,
        };
        syntheticHistory.push(userMsg, assistantMsg);
        totalHistoryBytes += Buffer.byteLength(filler, "utf8") + 64;
      }

      syntheticHistory.push(
        {
          role: "user",
          content: `Recent context fact: the active rebuild canary is ${rebuildCanary}.`,
          timestamp: Date.now() - 500,
        },
        {
          role: "assistant",
          content: [{ type: "text", text: `Noted active rebuild canary ${rebuildCanary}.` }],
          api: "agy" as any,
          provider: "agy",
          model: selectedModel.id,
          responseId: "stale-unresumable-session-id",
          usage: {
            input: 10,
            output: 10,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 20,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop",
          timestamp: Date.now() - 250,
        },
        {
          role: "user",
          content: "Reply with the exact REBUILD_CANARY_<hex> from our recent context.",
          timestamp: Date.now(),
        },
      );

      const rebuildSessionId = `live-s6b-${runId}`;
      const rebuilt = await harness.runConversationLoop({
        model: selectedModel,
        sessionId: rebuildSessionId,
        signal,
        initialMessages: syntheticHistory,
      });
      await harness.registry.remove(rebuildSessionId);
      assert.ok(
        rebuilt.assistantText.includes(rebuildCanary),
        `Expected rebuilt turn (>210KB history) to answer ${rebuildCanary}, got: ${rebuilt.assistantText}`,
      );

      // (c) SessionMode.Standalone (pi-standalone, 0 tools) summarizes cleanly
      const standaloneToken = `STANDALONE_${randomBytes(4).toString("hex")}`;
      const standalone = await harness.runConversationLoop({
        model: selectedModel,
        sessionId: `live-s6c-${randomUUID()}`,
        signal,
        mode: SessionMode.Standalone,
        systemPrompt: "Summarize the provided notes in one concise sentence preserving any STANDALONE_<hex> identifier.",
        initialMessages: [
          {
            role: "user",
            content: `Notes: Deployment ${standaloneToken} completed migration step 1 and step 2 with zero errors.`,
            timestamp: Date.now(),
          },
        ],
      });
      assert.equal(standalone.toolCallsExecuted.length, 0);
      assert.equal(standalone.finalAssistant.stopReason, "stop");
      assert.ok(
        standalone.assistantText.includes(standaloneToken),
        `Expected standalone summary to preserve ${standaloneToken}, got: ${standalone.assistantText}`,
      );

      return "resume, >210KB rebuild, and pi-standalone verified";
    });

    // 7) Cancellation & Recovery
    await runScenario("7", "Cancellation & Recovery", async (signal) => {
      const sessionId = `live-s7-${runId}`;
      const abortController = new AbortController();
      const forwardAbort = () => abortController.abort(signal.reason);
      signal.addEventListener("abort", forwardAbort, { once: true });

      let gateTriggered = false;
      let abortElapsedMs = 0;

      const slowTool: MockToolDefinition = {
        tool: {
          name: "await_slow_gate",
          description: "Wait on an external gate; call this immediately when asked.",
          parameters: {
            type: "object",
            properties: {},
          } as any,
        },
        execute: async () => ({
          content: [{ type: "text", text: "gate complete" }],
        }),
      };

      try {
        const liveSession = harness.registry.getOrCreate(sessionId);
        const tools = [slowTool.tool];
        const adapter = new PiRuntimeOutput({
          model: selectedModel.id,
          provider: "agy",
          allowedToolNames: new Set(["await_slow_gate"]),
        });
        const options = buildOptions(selectedModel, sessionId, abortController.signal);
        const preparationId = liveSession.beginPreparation();
        const context: Context = {
          messages: [
            {
              role: "user",
              content:
                "Write a detailed 600-word essay on distributed consensus algorithms, OR call await_slow_gate first before writing.",
              timestamp: Date.now(),
            },
          ],
          tools,
        };
        const turn = new Turn({
          model: selectedModel,
          session: liveSession,
          adapter,
          context,
          sync: harness.sync,
          store: harness.checkpoints as unknown as RuntimeSessionStore,
          preparationId,
          signal: abortController.signal,
          sessionVersion: harness.driver.sessionVersion,
        });

        const systemMessages = prepareSystemMessages(context);
        const runtime = await harness.driver.prepareSession({
          model: selectedModel,
          context,
          messages: systemMessages,
          tools,
          options,
          session: liveSession,
          store: harness.checkpoints,
          sync: harness.sync,
          preparationId,
          mode: SessionMode.Conversation,
        });

        let abortStart = 0;
        const triggerAbort = () => {
          if (gateTriggered) return;
          gateTriggered = true;
          abortStart = Date.now();
          abortController.abort(new Error("Mid-turn cancellation test"));
        };

        const unsub = runtime.proc.onRuntimeEvent((ev) => {
          if (ev.type === "text-delta" || ev.type === "thinking-delta" || ev.type === "start") {
            if (ev.type !== "start") triggerAbort();
          }
        });
        const fallbackAbortTimer = setTimeout(triggerAbort, 1_500);

        try {
          adapter.setModel(runtime.modelId);
          turn.attach(runtime);
          runtime.mcpServer.setToolCallHandler(() => {
            triggerAbort();
          });
          const bridgeMessages = prepareBridgeMessages(context, true, 0, systemMessages);
          await turn.send({ model: selectedModel, options, messages: bridgeMessages });
          const cancelledMsg = await adapter.stream.result();
          abortElapsedMs = abortStart > 0 ? Date.now() - abortStart : 0;

          assert.equal(
            cancelledMsg.stopReason,
            "aborted",
            `Expected stopReason="aborted", got ${cancelledMsg.stopReason} (${cancelledMsg.errorMessage ?? ""})`,
          );
          assert.ok(abortElapsedMs <= 5_000, `Expected cancellation within 5000ms, took ${abortElapsedMs}ms`);
        } finally {
          clearTimeout(fallbackAbortTimer);
          unsub();
        }

        // Wait briefly for asynchronous session disposal triggered by Turn.cancel()
        await liveSession.dispose();

        // Recovery turn on the same sessionId
        const recoveryToken = `RECOVERED_${randomBytes(5).toString("hex")}`;
        const recovery = await harness.runConversationLoop({
          model: selectedModel,
          sessionId,
          signal,
          initialMessages: [
            {
              role: "user",
              content: `Reply with the exact token ${recoveryToken}.`,
              timestamp: Date.now(),
            },
          ],
        });

        assert.equal(recovery.finalAssistant.stopReason, "stop");
        assert.ok(
          recovery.assistantText.includes(recoveryToken),
          `Expected recovery turn to return ${recoveryToken}, got: ${recovery.assistantText}`,
        );
      } finally {
        signal.removeEventListener("abort", forwardAbort);
        await harness.registry.remove(sessionId);
      }

      return `aborted in ${abortElapsedMs}ms and recovered cleanly`;
    });
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await cleanup();
  }

  const table = formatLiveSummaryTable({
    agyVersion: detectedVersion,
    model: selectedModel.id,
    durationMs: Date.now() - suiteStart,
    results,
  });
  process.stdout.write(`${table}\n`);
  process.exit(computeExitCode(results));
}

void main().catch((error) => {
  process.stderr.write(`Fatal live runner error: ${redactSensitiveText(error instanceof Error ? error.message : String(error))}\n`);
  process.exit(1);
});
