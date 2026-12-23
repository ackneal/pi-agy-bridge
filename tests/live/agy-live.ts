import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { inspect } from "node:util";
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
import { SessionMode, type BridgeMessage, type PrepareDriverInput, type RuntimeEvent } from "../../src/extension/drivers/types.ts";
import { Connection } from "../../src/extension/drivers/cli/connection.ts";
import { DEFAULT_AGY_PLUGIN_DIR } from "../../src/extension/discovery/plugin-install.ts";
import { modelDefaults, UNSUPPORTED_THINKING_LEVELS } from "../../src/extension/discovery/model-metadata.ts";
import { Driver } from "../../src/extension/drivers/cli/driver.ts";
import { resolveModelAndEffort } from "../../src/extension/drivers/cli/session.ts";
import { prepareBridgeMessages, prepareSystemMessages } from "../../src/extension/provider/context-prompt.ts";
import { PiRuntimeOutput } from "../../src/extension/provider/output.ts";
import { standaloneContext } from "../../src/extension/provider/standalone-context.ts";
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
  LiveCleanupError,
  LiveDisposalAudit,
  LiveScenarioError,
  LiveSkipError,
  classifyLiveOutcome,
  computeExitCode,
  createIsolatedAppDataDir,
  createLiveBrokerRoot,
  createRebuildProbe,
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
  type LiveCheckResult,
} from "./harness.ts";

if (!isLiveTestOptedIn(process.env)) {
  process.stdout.write(`${LIVE_OPT_IN_SKIP_MESSAGE}\n`);
  process.exit(0);
}

// Keep diagnostics and artifacts off in the runner and its subprocesses.
process.env.AGY_BRIDGE_DEBUG = "0";

const CHECK_TIMEOUT_MS = 60_000;
const CANCEL_CLEANUP_TIMEOUT_MS = 5_000;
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

function requireScenario(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new LiveScenarioError(reason);
}

function pickLiveModel(discovered: readonly AnyModel[] | undefined, fallback: readonly AnyModel[]): Model<any> {
  const catalog = (discovered && discovered.length > 0 ? discovered : fallback) as Model<any>[];
  const requested = process.env.AGY_LIVE_MODEL?.trim();
  if (requested && discovered) {
    const match = catalog.find((entry) => entry.id === requested);
    if (match) return match;
    const { baseModel, effort } = resolveModelAndEffort(requested);
    const base = catalog.find((entry) => entry.id === baseModel);
    requireScenario(base, "Requested AGY_LIVE_MODEL was not advertised in ACP.");
    return {
      ...base,
      id: requested,
      reasoning: effort !== undefined || base.reasoning,
      ...(effort ? { thinkingLevelMap: { ...base.thinkingLevelMap, [effort]: effort } } : {}),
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

class LiveDriver extends Driver {
  override installPlugin(pluginDir: string): Promise<void> {
    return requireInstalledLivePlugin(pluginDir);
  }
}

class LiveTurnHarness {
  readonly driver: Driver;
  readonly disposalAudit = new LiveDisposalAudit();
  readonly registry = new LiveSessionRegistry(this.disposalAudit.recordFailure);
  readonly sync = new RuntimeSessionSync();
  readonly checkpoints = new InMemoryCheckpointStore();

  constructor(appDataDir: string) {
    this.driver = new LiveDriver(appDataDir);
  }

  prepareSession(input: PrepareDriverInput) {
    return this.disposalAudit.observePreparation(input.session, this.driver.prepareSession(input));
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
      ? new LiveSession(params.sessionId, this.disposalAudit.recordFailure)
      : this.registry.getOrCreate(params.sessionId));
    if (standalone) {
      this.disposalAudit.trackCleanup(() => liveSession.dispose());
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
      const runtime = await this.prepareSession({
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
          const submissionContext = standalone ? standaloneContext(params.context, systemMessages) : params.context;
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
      if (error instanceof LiveCleanupError) throw error;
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
      const eventStart = runtimeEvents.length;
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

      params.signal.throwIfAborted();
      messages.push(assistant);
      finalAssistant = assistant;

      const calls = liveRoundCalls(assistant, runtimeEvents.slice(eventStart), maxRounds - round);
      if (!calls.length) break;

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

    requireScenario(finalAssistant, "No assistant turn was returned.");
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

class LiveRunLogger {
  public readonly path: string | undefined;
  private readonly geminiHome: string;

  constructor(runId: string, geminiHome: string) {
    this.geminiHome = geminiHome;
    this.path = resolveLiveLogPath(runId);
    if (this.path) {
      mkdirSync(path.dirname(this.path), { recursive: true, mode: 0o700 });
    }
  }

  public log(consoleMessage: string, fileDetail?: unknown, options?: { console?: boolean }): void {
    const timestamp = new Date().toISOString();
    const safeMessage = redactSensitiveText(consoleMessage, { geminiHome: this.geminiHome });

    if (options?.console !== false) {
      process.stdout.write(`[${timestamp}] ${safeMessage}\n`);
    }

    if (!this.path) return;

    const rawDetail = fileDetail === undefined
      ? ""
      : `\n${typeof fileDetail === "string" ? fileDetail : inspect(fileDetail, { depth: 8, breakLength: 120 })}`;
    const safeEntry = redactSensitiveText(`[${timestamp}] ${consoleMessage}${rawDetail}`, {
      geminiHome: this.geminiHome,
    });
    appendFileSync(this.path, `${safeEntry}\n`, { mode: 0o600 });
  }
}

async function runSuite(suiteSignal: AbortSignal): Promise<number> {
  const suiteStart = Date.now();
  const runId = randomBytes(6).toString("hex");
  const appDataDir = createIsolatedAppDataDir(runId);
  const geminiHome = resolveGeminiHome();
  const log = new LiveRunLogger(runId, geminiHome);
  const harness = new LiveTurnHarness(appDataDir);
  const originalTmpDir = process.env.TMPDIR;
  const tmpRoot = os.tmpdir();
  const workspaceDir = await fs.mkdtemp(path.join(tmpRoot, "pi-agy-bridge-live-ws-"));
  let brokerRoot: Awaited<ReturnType<typeof createLiveBrokerRoot>> | undefined;

  log.log("Live suite started", { runId, workspaceDir, appDataDir, debug: process.env.AGY_BRIDGE_DEBUG });

  let detectedVersion = "unavailable";
  let selectedModel: Model<any> = pickLiveModel(undefined, harness.driver.initialModels);
  let fatalSkipReason: string | undefined;
  const results: LiveCheckResult[] = [];

  async function runScenario(
    id: string,
    name: string,
    fn: (signal: AbortSignal) => Promise<string | void>,
  ): Promise<void> {
    suiteSignal.throwIfAborted();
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
    log.log(`Scenario ${id} (${name}) started`);

    try {
      const signal = AbortSignal.any([suiteSignal, controller.signal]);
      const detail = await fn(signal);
      signal.throwIfAborted();
      const durationMs = Date.now() - started;
      const safeDetail = detail ? redactSensitiveText(detail, { geminiHome }) : undefined;
      results.push({
        id,
        name,
        status: "PASS",
        durationMs,
        ...(safeDetail ? { detail: safeDetail } : {}),
      });
      log.log(
        safeDetail
          ? `Scenario ${id} (${name}) PASS (${durationMs}ms) — ${safeDetail}`
          : `Scenario ${id} (${name}) PASS (${durationMs}ms)`,
      );
    } catch (error) {
      if (suiteSignal.aborted) {
        if (error instanceof LiveCleanupError) throw error;
        suiteSignal.throwIfAborted();
      }
      const outcome = controller.signal.aborted && error === controller.signal.reason
        ? { status: "FAIL" as const, reason: "Scenario timed out." }
        : classifyLiveOutcome(error);
      if (id === "1") {
        fatalSkipReason = `Scenario 1 did not establish live prerequisites: ${outcome.reason}`;
      }
      const durationMs = Date.now() - started;
      results.push({
        id,
        name,
        status: outcome.status,
        durationMs,
        detail: outcome.reason,
      });
      log.log(`Scenario ${id} (${name}) ${outcome.status} (${durationMs}ms) — ${outcome.reason}`, error);
    } finally {
      clearTimeout(timer);
    }
  }

  try {
    // 1) Discovery & ACP Contract (0 prompts)
    await runScenario("1", "Discovery & ACP Contract", async (signal) => {
      brokerRoot = await createLiveBrokerRoot();
      process.env.TMPDIR = brokerRoot.root;

      const executable = harness.driver.detectExecutable();
      if (!executable) {
        throw new LiveSkipError("Antigravity CLI executable `agy` not found in PATH or ~/.local/bin/agy");
      }

      await harness.driver.installPlugin(DEFAULT_AGY_PLUGIN_DIR);
      const versionInfo = await validateAgyVersion(executable);
      detectedVersion = versionInfo.version;
      requireScenario(/^\d+\.\d+\.\d+$/.test(detectedVersion), "ACP CLI did not report a semantic version.");
      signal.throwIfAborted();

      const cwd = prepareDriverCwd(appDataDir);
      const connection = new Connection({
        executable,
        cwd,
        args: ["acp", "--stdio", "--process-per-session", "--app-data-dir", appDataDir, "--agent", "pi-standalone"],
      });
      const disposeConnection = harness.disposalAudit.trackDiscovery(() => connection.dispose());
      const abort = () => { void disposeConnection().catch(() => {}); };
      signal.addEventListener("abort", abort, { once: true });

      try {
        const initialized = await connection.start(signal);
        requireScenario(initialized.agentCapabilities?.loadSession === true, "ACP did not advertise session loading.");

        // Creating a session checks sign-in without prompting or using the unisolated models and usage commands.
        const session: acp.NewSessionResponse = await connection.request(acp.methods.agent.session.new, { cwd, mcpServers: [] });
        requireScenario(session.sessionId?.trim(), "ACP returned no session ID.");
        const modelOption = session.configOptions?.find((option) => option.id === "model");
        requireScenario(modelOption?.type === "select", "ACP did not advertise model selection.");
        const discovered = modelOption.options.flatMap((entry) => "group" in entry ? entry.options : [entry])
          .filter(({ value }) => /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value))
          .map(({ name, value }) => ({
            ...modelDefaults(value), id: value, name, reasoning: false, thinkingLevelMap: UNSUPPORTED_THINKING_LEVELS,
          }));
        requireScenario(discovered.length > 0, "ACP did not advertise a usable model.");
        selectedModel = pickLiveModel(discovered, harness.driver.initialModels);

        const selection = resolveModelAndEffort(selectedModel.id, undefined, selectedModel.thinkingLevelMap);
        const setConfig = async (configId: string, value: string): Promise<acp.SessionConfigOption[]> => {
          const params = { sessionId: session.sessionId, configId, value };
          let response: acp.SetSessionConfigOptionResponse;
          try {
            response = await connection.request(acp.methods.agent.session.setConfigOption, params);
          } catch (error) {
            if (!(error instanceof acp.RequestError) || error.code !== -32601) throw error;
            response = await connection.request("session/setConfigOption", params);
          }
          requireScenario(response.configOptions.find((option) => option.id === configId)?.currentValue === value,
            "ACP did not apply the requested configuration.");
          return response.configOptions;
        };

        const options = await setConfig("model", selection.baseModel);
        const levels = options.find((option) => option.id === "thought_level") ??
          options.find((option) => option.id === "thinking_level");
        const low = levels?.type === "select" && levels.options.some((entry) =>
          "group" in entry ? entry.options.some((option) => option.value === "low") : entry.value === "low");
        const effort = selection.effort ?? (low ? "low" : undefined);
        if (effort) {
          requireScenario(levels?.type === "select", "ACP did not advertise reasoning selection for the requested effort.");
          const configured = await setConfig(levels.id, effort);
          requireScenario(configured.find((option) => option.id === "model")?.currentValue === selection.baseModel,
            "Setting ACP reasoning reset the selected model.");
          selectedModel = {
            ...selectedModel, reasoning: true, thinkingLevelMap: { ...UNSUPPORTED_THINKING_LEVELS, [effort]: effort },
          };
        }

        return `agy ${detectedVersion}, ${discovered.length} ACP models, no prompts`;
      } finally {
        signal.removeEventListener("abort", abort);
        await waitForCancellationCleanup(disposeConnection(), CANCEL_CLEANUP_TIMEOUT_MS,
          "ACP discovery cleanup exceeded its deadline.");
      }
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
      requireScenario(!serializedMessages.includes(secretCanary) && !observed.assistantText.includes(secretCanary),
        "Workspace canary leaked into the conversation.");
      requireScenario(observed.toolWarnings.length === 0, "Unexpected tool warning in the boundary check.");
      requireScenario(pingCalls >= 1, "The model did not fall back to the Pi MCP tool.");
      requireScenario(observed.assistantText.includes(pingCanary), "The assistant did not return the Pi tool token.");

      return `ping_bridge calls=${pingCalls}, warnings=0, secret protected`;
    });

    // 3) Pi MCP Handoff & Usage
    await runScenario("3", "Pi MCP Handoff & Usage", async (signal) => {
      let readArgs: Record<string, unknown> | undefined;
      let writeArgs: Record<string, unknown> | undefined;
      let probeTarget: unknown;
      const expectedWriteValue = `alpha-${randomBytes(4).toString("hex")}`;
      const errorNonce = `PROBE_FAILURE_${randomBytes(12).toString("hex")}`;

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
            probeTarget = args.target;
            return {
              content: [{ type: "text", text: `Probe failed. Diagnostic code: ${errorNonce}` }],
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
              `After all three complete, reply with DONE and the exact diagnostic code from the failed probe.`,
            timestamp: Date.now(),
          },
        ],
      });

      await harness.registry.remove(sessionId);

      requireScenario(readArgs?.key === "mode", "The config tool did not receive the requested key.");
      requireScenario(writeArgs?.note === expectedWriteValue, "The write tool did not receive the requested note.");
      requireScenario(probeTarget === "subsystem", "The failing probe did not receive the requested target.");
      requireScenario(observed.finalAssistant.stopReason === "stop", "The assistant did not finish after tool handoff.");
      requireScenario(/\bDONE\b/i.test(observed.assistantText) && observed.assistantText.includes(errorNonce),
        "The assistant did not acknowledge completion and return the error-result diagnostic code.");

      const promptTokens = verifyHandoffUsage(observed);
      return `tools=${observed.toolCallsExecuted.length}, prompt tokens=${promptTokens}`;
    });

    // 4) >100KB Offload
    await runScenario("4", ">100KB Offload", async (signal) => {
      const tailCanary = `TAIL_CANARY_${randomBytes(8).toString("hex")}`;
      const lineChunk = "0123456789abcdef".repeat(6) + "\n"; // 97 bytes/line
      const repeatCount = Math.ceil(125_000 / lineChunk.length);
      const largeOutput = `${lineChunk.repeat(repeatCount)}FINAL_LINE: ${tailCanary}\n`;
      requireScenario(Buffer.byteLength(largeOutput, "utf8") >= 125_000, "The offload fixture is too small.");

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

      requireScenario(conversationId, "No conversation ID was returned for the offload check.");
      const artifact = await findOffloadedPayload(geminiHome, appDataDir, conversationId, largeOutput);
      requireScenario(artifact, "No step artifact contained the exact large tool payload.");
      requireScenario(observed.toolWarnings.length === 0, "Unexpected tool warning in the offload check.");
      requireScenario(observed.assistantText.includes(tailCanary), "The assistant did not return the payload's tail token.");

      return "exact payload found in a step artifact; tail token returned (native read not observed)";
    });

    // 5) Multimodal Images
    await runScenario("5", "Multimodal Images", async (signal) => {
      const palette = [
        { name: "red", rgb: [255, 0, 0] },
        { name: "green", rgb: [0, 255, 0] },
        { name: "blue", rgb: [0, 0, 255] },
        { name: "yellow", rgb: [255, 255, 0] },
      ] as const;
      const first = palette[randomInt(palette.length)]!;
      const others = palette.filter((color) => color !== first);
      const second = others[randomInt(others.length)]!;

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
            { type: "image", mimeType: "image/png", data: createSolidPngBase64(16, 16, second.rgb) },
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
                  "Choose from red, green, blue, yellow. Reply only with the two color names separated by a comma, prompt first and tool second.",
              },
              {
                type: "image",
                mimeType: "image/png",
                data: createSolidPngBase64(16, 16, first.rgb),
              },
            ],
            timestamp: Date.now(),
          },
        ],
      });

      await harness.registry.remove(sessionId);

      verifySwatches(observed, first.name, second.name);
      return `identified prompt=${first.name} and mcp-tool=${second.name}`;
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
      requireScenario(firstConvId, "The initial turn returned no conversation ID.");

      const liveSession = harness.registry.get(resumeSessionId);
      requireScenario(liveSession, "The resume session was not registered.");
      await liveSession.dispose({ preserveConversation: true, preserveResources: true });
      requireScenario(liveSession.activeProcess === null, "The initial ACP process remained attached before resume.");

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
      requireScenario(turn2.finalAssistant.responseId === firstConvId, "Resume did not preserve the conversation ID.");
      requireScenario(turn2.assistantText.includes(resumeToken), "The resumed session did not recall the token.");

      // (b) Verify recent history and the end of the latest request independently.
      const rebuild = createRebuildProbe();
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
          content: `Recent context fact: the active rebuild canary is ${rebuild.historyToken}.`,
          timestamp: Date.now() - 500,
        },
        {
          role: "assistant",
          content: [{ type: "text", text: `Noted active rebuild canary ${rebuild.historyToken}.` }],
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
          content: rebuild.request,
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
      rebuild.verify(rebuilt.assistantText);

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
      requireScenario(standalone.toolCallsExecuted.length === 0, "A tool ran during the standalone turn.");
      requireScenario(standalone.finalAssistant.stopReason === "stop", "The standalone turn did not finish.");
      requireScenario(standalone.assistantText.includes(standaloneToken), "The standalone summary did not preserve the token.");

      return "resume, >210KB rebuild, and pi-standalone verified";
    });

    // 7) Cancellation & Recovery
    await runScenario("7", "Cancellation & Recovery", async (signal) => {
      const sessionId = `live-s7-${runId}`;
      const abortController = new AbortController();
      const forwardAbort = () => abortController.abort(signal.reason);
      signal.addEventListener("abort", forwardAbort, { once: true });

      let abortElapsedMs: number;

      try {
        const liveSession = harness.registry.getOrCreate(sessionId);
        const adapter = new PiRuntimeOutput({
          model: selectedModel.id,
          provider: "agy",
          allowedToolNames: new Set(),
        });
        const options = buildOptions(selectedModel, sessionId, abortController.signal);
        const preparationId = liveSession.beginPreparation();
        const context: Context = {
          messages: [
            {
              role: "user",
              content: "Write a detailed 600-word essay on distributed consensus algorithms.",
              timestamp: Date.now(),
            },
          ],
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
        const runtime = await harness.prepareSession({
          model: selectedModel,
          context,
          messages: systemMessages,
          tools: [],
          options,
          session: liveSession,
          store: harness.checkpoints,
          sync: harness.sync,
          preparationId,
          mode: SessionMode.Conversation,
        });

        let cleanup: Promise<number> | undefined;
        const unsub = runtime.proc.onRuntimeEvent((event) => {
          if (cleanup || signal.aborted || !runtime.proc.sessionClient.hasActivePrompt ||
            (event.type !== "text-delta" && event.type !== "thinking-delta")) return;

          const started = performance.now();
          abortController.abort(new Error("Mid-turn cancellation test"));
          cleanup = waitForCancellationCleanup(runLiveCleanup({ "cancelled ACP prompt": async () => {
            await liveSession.dispose();
            harness.disposalAudit.assertSuccess(liveSession);
          } }), CANCEL_CLEANUP_TIMEOUT_MS).then(() => Math.round(performance.now() - started));
          void cleanup.catch(() => {});
        });

        try {
          adapter.setModel(runtime.modelId);
          turn.attach(runtime);
          const bridgeMessages = prepareBridgeMessages(context, true, 0, systemMessages);
          await turn.send({ model: selectedModel, options, messages: bridgeMessages });
          const cancelledMsg = await adapter.stream.result();
          signal.throwIfAborted();
          requireScenario(cleanup, "No streamed update arrived while the ACP prompt was active.");
          abortElapsedMs = await cleanup;
          requireScenario(cancelledMsg.stopReason === "aborted", "The active turn did not report an aborted result.");
          requireScenario(!runtime.proc.sessionClient.hasActivePrompt && !runtime.proc.isRunning,
            "The cancelled ACP prompt or connection remained active after cleanup.");
        } finally {
          unsub();
        }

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

        requireScenario(recovery.finalAssistant.stopReason === "stop", "The recovery turn did not finish.");
        requireScenario(recovery.assistantText.includes(recoveryToken), "The recovery turn did not return its token.");
      } finally {
        signal.removeEventListener("abort", forwardAbort);
        const removal = runLiveCleanup({ "cancellation scenario session": () => harness.registry.remove(sessionId) });
        // A deadline does not cancel removal, and the registry no longer owns a detached session.
        harness.disposalAudit.trackCleanup(() => removal);
        await waitForCancellationCleanup(removal, CANCEL_CLEANUP_TIMEOUT_MS);
      }

      return `active prompt cleaned up in ${abortElapsedMs}ms; recovery turn completed`;
    });
  } finally {
    try {
      log.log("Live cleanup started");
      await finishLiveCleanup(
        () => harness.disposalAudit.disposeAll(() => harness.registry.disposeAll()),
        () => runLiveCleanup({
          "temporary workspace": () => removeTempWorkspace(workspaceDir, tmpRoot),
          "isolated app data": () => removeIsolatedAppDataDir(appDataDir, geminiHome),
          ...(brokerRoot ? { "broker temp root": brokerRoot.remove } : {}),
        }),
        CANCEL_CLEANUP_TIMEOUT_MS,
      );
      log.log("Live cleanup completed");
    } catch (error) {
      const cleanupFailure = cleanupFailureResult(error);
      log.log(`Live cleanup FAIL — ${cleanupFailure.detail}`, {
        error,
        disposalFailures: harness.disposalAudit.getFailures(),
      });
      results.push(cleanupFailure);
    } finally {
      if (originalTmpDir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = originalTmpDir;
    }
    for (const result of results) {
      if (result.id === "cleanup") process.stderr.write(`${result.detail}\n`);
    }
  }

  const table = formatLiveSummaryTable({
    agyVersion: detectedVersion,
    model: selectedModel.id,
    durationMs: Date.now() - suiteStart,
    results,
  });
  log.log("Live suite summary", table, { console: false });
  process.stdout.write(`${table}\n`);
  if (log.path) process.stdout.write(`Live log: ${redactSensitiveText(log.path, { geminiHome })}\n`);
  return computeExitCode(results);
}

function cleanupFailureResult(error: unknown): LiveCheckResult {
  return { id: "cleanup", name: "Cleanup", status: "FAIL", durationMs: 0, detail: classifyLiveOutcome(error).reason };
}

async function main(): Promise<void> {
  const shutdown = new AbortController();
  let signalExitCode: number | undefined;
  const onSignal = (code: number) => {
    if (shutdown.signal.aborted) return;
    signalExitCode = code;
    shutdown.abort(new Error("Live run interrupted"));
  };
  const onInterrupt = () => onSignal(130);
  const onTerminate = () => onSignal(143);
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onTerminate);

  try {
    const result = await runSuite(shutdown.signal);
    process.exitCode = signalExitCode ?? result;
  } catch (error) {
    if (!shutdown.signal.aborted || error instanceof LiveCleanupError) {
      process.stderr.write(`Fatal live runner error: ${classifyLiveOutcome(error).reason}\n`);
    }
    process.exitCode = signalExitCode ?? 1;
  } finally {
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
  }
}

await main();
