import path from "node:path";
import { getAgentDir, readStoredCredential, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type {
  AnyModel,
  AssistantMessageEventStream,
  Context,
  Model,
  SimpleStreamOptions,
  Tool,
  Usage,
} from "@earendil-works/pi-ai";
import { getCurrentTools, isModelType, normalizeContext } from "@earendil-works/pi-ai";
import { PiRuntimeOutput } from "./output.ts";
import { restoreStoredAgyModels } from "../discovery/models.ts";
import { Turn } from "./turn.ts";
import {
  LiveSession,
  LiveSessionRegistry,
  PiContextAdapter,
} from "../session/session.ts";
import { RuntimeSessionStore, RuntimeSessionSync } from "../session/state.ts";
import type { AgyUsage } from "../runtime/usage.ts";
import { createBridgeDriver } from "../drivers/driver.ts";
import { Driver as CliDriver } from "../drivers/cli/driver.ts";
import { DEFAULT_AGY_PLUGIN_DIR } from "../discovery/plugin-install.ts";
import type { BridgeDriver, DriverFailure, DriverId, ToolWarningReason, ToolWarningStatus } from "../drivers/types.ts";
import { debugArtifact, debugLog } from "../shared/debug.ts";
import { AgyAuthentication, getAgyBridgeAuthEnvironment, isAgyBridgeEnabled } from "./auth.ts";
import { synchronizeAgyAuthentication } from "./auth-sync.ts";
import { collectDoctorReport, type DoctorOptions } from "./doctor.ts";
import { formatToolWarning } from "./tool-warning.ts";
import { AcpInstallationProgress } from "./installation-progress.ts";
import { ProgressStatus } from "./progress.ts";
import { prepareBridgeMessages, prepareSystemMessages } from "./context-prompt.ts";
import { SessionMode, type ContentPart } from "../drivers/types.ts";
import { resolveRelease } from "../drivers/acp/release.ts";

export function streamProvider(
  model: Model<any>,
  context: Context,
  options: SimpleStreamOptions | undefined,
  bridge: Bridge
): AssistantMessageEventStream {
  debugArtifact("provider-context", { model: model.id, sessionId: options?.sessionId, context });
  const contextTools = context.tools ?? [];
  const piSessionId = options?.sessionId;
  // Pi compaction/branch summaries use fresh routing IDs with caching disabled.
  // This is a heuristic: a bound summary (including bug reports) cannot be
  // distinguished from a cache-disabled conversation without a purpose flag.
  const standalone = Boolean(piSessionId && options?.cacheRetention === "none" &&
    !bridge.piContextAdapter.getSessionManager(piSessionId));
  const tools = standalone ? [] : bridge.getTools(context);
  debugLog("mcp", "Pi provider context keys:", Object.keys(context));
  debugLog("mcp", "Pi provider context tools:", contextTools.map((tool) => tool.name));
  debugLog("mcp", "Pi bridge tools:", tools.map((tool) => tool.name));
  const bridgeToolNameSet = new Set(tools.map((tool) => tool.name));
  const adapter = new PiRuntimeOutput({
    model: model.id,
    provider: model.provider ?? "agy",
    allowedToolNames: bridgeToolNameSet,
  });
  const stream = adapter.stream;

  if (options?.signal?.aborted) {
    adapter.handleTermination("aborted", "Request was aborted before execution started");
    return stream;
  }

  if (!piSessionId) {
    adapter.handleTermination("error", `Pi did not provide a sessionId for the ${bridge.driver.label} runtime`);
    return stream;
  }

  try {
    bridge.driver.validateSelection(model, options);
  } catch (error) {
    adapter.handleTermination("error", error instanceof Error ? error.message : String(error));
    return stream;
  }

  const mode = standalone ? SessionMode.Standalone : SessionMode.Conversation;
  const liveSession = standalone
    ? new LiveSession(piSessionId)
    : bridge.liveSessions.getOrCreate(piSessionId);
  const preparationId = liveSession.beginPreparation();
  const turn = new Turn({
    model,
    session: liveSession,
    adapter,
    context,
    sync: bridge.runtimeSessionSync,
    store: standalone ? undefined : bridge.runtimeSessionStore,
    preparationId,
    signal: options?.signal,
    sessionVersion: bridge.driver.sessionVersion,
    onWarning: (name, args, status, reason) => bridge.warnTool(name, args, status, reason),
    ...(!standalone ? { onAccounting: (usage: Usage) => {
      const manager = bridge.piContextAdapter.getSessionManager(piSessionId);
      if (!manager) throw new Error("Pi session is unavailable for usage accounting");
      manager.appendUsage("agy_turn", model.provider ?? "agy", adapter.message.model, usage);
    } } : {}),
  });

  (async () => {
    try {
      const systemMessages = prepareSystemMessages(context);
      const runtime = await bridge.driver.prepareSession({
        model, context, messages: systemMessages, tools, options, session: liveSession, preparationId,
        // Standalone routing must not consult or invalidate conversation checkpoints.
        store: standalone ? { get: async () => undefined, delete: async () => {} } : bridge.runtimeSessionStore,
        sync: bridge.runtimeSessionSync,
        mode,
      });
      const mcpServer = runtime.mcpServer;
      adapter.setModel(runtime.modelId);
      turn.attach(runtime);
      if (adapter.isCompleted()) return;

      const syncedMessageCount = runtime.reconstructContext ? 0 :
        bridge.runtimeSessionSync.getSyncedMessageCount(liveSession) ?? Math.max(0, context.messages.length - 1);
      const newMessages = context.messages.slice(syncedMessageCount);
      const toolResults = newMessages.filter((message) => message.role === "toolResult");
      const contextUpdates = newMessages.filter((message) => message.role !== "toolResult");
      // A stdin prompt starts another AGY turn. Carry updates with the pending MCP
      // response instead so the current turn sees them before resuming.
      const hasPendingCalls = mcpServer.hasPendingCalls;
      const contextUpdate = hasPendingCalls && contextUpdates.length > 0
        ? runtime.proc.serializeContextUpdate(contextUpdates)
        : undefined;
      const enqueuedToolResults = hasPendingCalls
        ? mcpServer.resolveToolResults(toolResults, contextUpdate)
        : 0;
      if (enqueuedToolResults > 0) {
        await turn.recordAcceptedContext();
        // Installing a handler can immediately dispatch calls queued during the
        // preceding Pi turn. Record its results before opening the next batch.
        turn.openToolDispatch();
        return;
      }

      if (mcpServer.hasPendingCalls) {
        throw new Error(`${bridge.driver.label} is waiting for Pi tool results, but no matching result was returned`);
      }

      turn.openToolDispatch();

      const submissionContext: Context = standalone ? { messages: context.messages.flatMap((message) => {
        if (message.role === "system") return [];
        const content = typeof message.content === "string" ? message.content
          : message.content.filter((part): part is ContentPart => part.type === "text" || part.type === "image");
        return [{ role: "user" as const, content, timestamp: message.timestamp }];
      }) } : context;
      const messages = prepareBridgeMessages(submissionContext, runtime.reconstructContext, syncedMessageCount, systemMessages, runtime.replayToolResultsFrom);
      await turn.send({ model, options, messages });
    } catch (error) {
      turn.fail(error);
    } finally {
      if (standalone) {
        try {
          await stream.result();
        } finally {
          await liveSession.dispose();
        }
      }
    }
  })().catch((error) => {
    debugLog("session", `${bridge.driver.label} turn cleanup failed:`, error);
  });

  return stream;
}

export class Bridge {
  private readonly pi: ExtensionAPI;
  private ui: ExtensionContext["ui"] | undefined;
  private readonly progressStatus = new ProgressStatus();
  private readonly installationProgress = new AcpInstallationProgress(() => this.ui, undefined, this.progressStatus);
  private models: AnyModel[] = [];
  public driver: BridgeDriver;
  private discoveryError: DriverFailure | undefined;
  private usageRefresh: Promise<AgyUsage | undefined> | undefined;
  private readonly authentication: AgyAuthentication;
  private startupAuthenticationStarted = false;
  private authenticationReminder: { dismiss: () => void; timer: ReturnType<typeof setTimeout> } | undefined;
  private runtimeLifetime = new AbortController();
  private readonly lifetime = new AbortController();
  private readonly sessionIds = new Set<string>();
  public readonly liveSessions = new LiveSessionRegistry();
  public readonly runtimeSessionSync = new RuntimeSessionSync();
  public readonly piContextAdapter = new PiContextAdapter();
  public readonly runtimeSessionStore = new RuntimeSessionStore(this.piContextAdapter);

  constructor(pi: ExtensionAPI, driver?: BridgeDriver) {
    this.pi = pi;
    const credential = driver ? undefined : readStoredCredential("agy", path.join(getAgentDir(), "auth.json"));
    const initialDriver = credential?.type === "oauth" && credential.driver === "cli"
      ? "cli"
      : "acp";
    this.driver = driver ?? createBridgeDriver(initialDriver);
    this.driver.onInstallationProgress = (progress) => this.installationProgress.update(progress);
    this.authentication = new AgyAuthentication(this.driver.authentication, async () => {
      this.runtimeLifetime.abort(new Error(`${this.driver.label} login changed the bridge session`));
      this.usageRefresh = undefined;
      await this.liveSessions.disposeAll();
      for (const sessionId of this.sessionIds) {
        if (this.piContextAdapter.getSessionManager(sessionId)) {
          await this.runtimeSessionStore.delete(sessionId);
        }
      }
      this.runtimeLifetime = new AbortController();
    }, this.driver.id);
  }

  private clearAuthenticationReminder(): void {
    const reminder = this.authenticationReminder;
    if (!reminder) return;
    this.authenticationReminder = undefined;
    clearTimeout(reminder.timer);
    reminder.dismiss();
  }

  private async refreshUsage(signal: AbortSignal): Promise<AgyUsage | undefined> {
    if (signal.aborted) return undefined;
    if (this.usageRefresh) return this.usageRefresh;

    const task = this.authentication.refreshUsage(signal, this.driver)
      .catch((error) => {
        if (!signal.aborted) {
          debugLog("usage", `${this.driver.label} usage check failed:`, error);
        }
        return undefined;
      })
      .finally(() => {
        if (this.usageRefresh === task) this.usageRefresh = undefined;
      });

    this.usageRefresh = task;
    return task;
  }

  public async switchDriver(driverId: DriverId, modelRegistry?: ExtensionContext["modelRegistry"]): Promise<{ signal: AbortSignal; warning?: string } | undefined> {
    this.lifetime.signal.throwIfAborted();
    if (this.driver.id === driverId) return;

    const driver = createBridgeDriver(driverId);
    driver.onInstallationProgress = (progress) => this.installationProgress.update(progress);
    if (driver.id === "cli" && !driver.detectExecutable()) throw new Error(`${driver.label} executable not found`);
    const lifetime = this.runtimeLifetime.signal;
    if (driver instanceof CliDriver) {
      lifetime.throwIfAborted();
      await driver.installPlugin(DEFAULT_AGY_PLUGIN_DIR);
      this.lifetime.signal.throwIfAborted();
      lifetime.throwIfAborted();
    }

    const models = await driver.discoverModels(lifetime) ?? driver.initialModels;
    lifetime.throwIfAborted();

    this.clearAuthenticationReminder();
    this.runtimeLifetime.abort(new Error("Antigravity bridge driver changed"));
    await this.liveSessions.disposeAll();
    this.lifetime.signal.throwIfAborted();
    if (this.runtimeLifetime.signal !== lifetime) throw new Error("Antigravity driver switch was superseded");

    this.driver = driver;
    this.authentication.setBackend(driver.authentication, driver.id);
    this.runtimeLifetime = new AbortController();
    const signal = this.runtimeLifetime.signal;

    this.usageRefresh = undefined;
    this.discoveryError = undefined;

    this.registerProvider(models);
    debugLog("provider", `Switched bridge driver to: ${driver.label} (${driverId})`);

    try {
      await modelRegistry?.refresh({ providers: ["agy"], allowNetwork: false });
    } catch (error) {
      return { signal, warning: `Switched to ${driver.label}, but Pi model registry refresh failed: ${error instanceof Error ? error.message : String(error)}` };
    }
    return { signal };
  }

  public warnTool(name: string, args: unknown, status: ToolWarningStatus, reason?: ToolWarningReason): void {
    const message = formatToolWarning(this.driver.id, name, args, status, reason);
    if (this.ui) {
      try {
        this.ui.notify(message, "warning");
        return;
      } catch (error) {
        debugLog("warning", "Could not display tool warning in Pi:", error);
      }
    }
    process.stderr.write(`${message}\n`);
  }

  public getTools(context: Context): Tool[] {
    // Pi 0.99.2 carries model-facing tool declarations in system-message deltas.
    if (context.tools !== undefined || context.messages.some((message) => message.role === "system")) {
      return getCurrentTools(normalizeContext(context).messages);
    }

    const activeTools = new Set(this.pi.getActiveTools());
    return this.pi.getAllTools().filter((tool) => activeTools.has(tool.name) && tool.exposure !== "hidden");
  }

  private showProgress(ctx: ExtensionContext | undefined, message: string): () => void {
    if (!ctx?.hasUI) return () => {};

    this.ui = ctx.ui;
    return this.progressStatus.show(ctx.ui, message);
  }

  private notifyUser(ctx: ExtensionContext | undefined, message: string, type: "info" | "warning" | "error" = "info"): void {
    try {
      if (ctx?.hasUI) {
        ctx.ui.notify(message, type);
        return;
      }
    } catch (error) {
      debugLog("notification", "Could not display bridge notification in Pi:", error);
    }
    console.error(message);
  }

  private async showDoctor(ctx?: ExtensionContext, warning?: string, lifetime = this.runtimeLifetime.signal): Promise<void> {
    if (lifetime.aborted) return;
    const finishProgress = this.showProgress(ctx, `Checking ${this.driver.label} diagnostics…`);
    let suffix = warning ? `\n\nWarning\n  ! ${warning}` : "";
    try {
      const authPath = path.join(getAgentDir(), "auth.json");
      const original = readStoredCredential("agy", authPath);
      const driver = this.driver;
      if (lifetime.aborted) return;
      const usage = await this.refreshUsage(lifetime);
      if (lifetime.aborted) return;
      if (this.authentication.status === "authenticated") this.clearAuthenticationReminder();
      try {
        await synchronizeAgyAuthentication(this.authentication, driver.id, authPath, lifetime, original);
        await ctx?.modelRegistry?.refresh({ providers: ["agy"], allowNetwork: false });
      } catch (error) {
        if (lifetime.aborted) return;
        debugLog("auth", "Doctor credential synchronization failed:", error);
        suffix += `\n\nWarning\n  ! Could not synchronize authentication: ${error instanceof Error ? error.message : String(error)}`;
      }
      if (lifetime.aborted) return;

      let authStatus: DoctorOptions["authStatus"] = this.authentication.status;
      if (authStatus === "unknown" && !this.authentication.failure && !this.authentication.usageError) {
        authStatus = isAgyBridgeEnabled(readStoredCredential("agy", authPath), driver.id)
          ? "saved"
          : "unauthenticated";
      }

      const report = await collectDoctorReport({
        driver: this.driver.id,
        executable: this.driver.detectExecutable(),
        pluginError: this.driver.pluginError,
        catalogModels: this.models,
        discoveryError: this.discoveryError,
        authStatus,
        authError: this.authentication.failure,
        usage,
        usageError: this.authentication.usageError,
      });
      if (lifetime.aborted) return;

      this.notifyUser(ctx, report + (authStatus === "unauthenticated"
        ? "\nRun /login and select Antigravity [pi-agy-bridge]." : "") + suffix);
    } catch (error) {
      if (lifetime.aborted) return;
      this.notifyUser(ctx, `Failed to collect diagnostics: ${error instanceof Error ? error.message : String(error)}${suffix}`, "error");
    } finally {
      finishProgress();
    }
  }

  public start(): void {
    this.pi.registerCommand("agy-bridge:doctor", {
      description: "Check the selected Antigravity driver, models, tools, authentication, and quota",
      handler: async (_args, ctx) => this.showDoctor(ctx),
    });

    this.pi.registerCommand("agy-bridge:driver", {
      description: "Select or switch the Antigravity driver (/agy-bridge:driver [cli|acp])",
      handler: async (args, ctx) => {
        let target = args?.trim().toLowerCase();
        if (!target && ctx?.hasUI) {
          const drivers = ["acp", "cli"] as const;
          const labels = drivers.map((id) => `${id.toUpperCase()}${id === this.driver.id ? " (current)" : ""}`);
          const selected = await ctx.ui.select("Select Antigravity driver", labels);
          if (selected === undefined) return;
          const driver = drivers[labels.indexOf(selected)];
          if (!driver) return;
          target = driver;
        }

        if (!target) {
          const acpPath = createBridgeDriver("acp").detectExecutable();
          const cliPath = createBridgeDriver("cli").detectExecutable();
          let acpStatus = acpPath ? `✓ Found (${acpPath})` : "Not installed — downloads automatically on first ACP use";
          if (!acpPath) {
            if (process.env.AGY_ACP_DIR?.trim()) acpStatus = "✗ Invalid AGY_ACP_DIR — check its absolute path, required files, and permissions, or unset it";
            else {
              try { resolveRelease(); }
              catch (error) { acpStatus = error instanceof Error ? error.message : String(error); }
            }
          }
          const status = [
            `Current driver: **${this.driver.label}** (${this.driver.id})`,
            "Default: ACP. Driver changes are explicit; automatic fallback is disabled.",
            "",
            "Available drivers:",
            `- **acp**: ${acpStatus}`,
            `- **cli**: ${cliPath ? `✓ Found (${cliPath})` : "✗ Not found"}`,
            "",
            "Usage: `/agy-bridge:driver cli` or `/agy-bridge:driver acp`",
          ].join("\n");

          this.notifyUser(ctx, status);
          return;
        }

        if (target !== "cli" && target !== "acp") {
          this.notifyUser(ctx, `Unknown driver "${target}". Available: cli, acp.`, "warning");
          return;
        }

        if (target === this.driver.id) {
          this.notifyUser(ctx, `Already using driver: **${this.driver.label}** (${target}).`);
          return;
        }

        const label = createBridgeDriver(target).label;
        const finishProgress = this.showProgress(ctx, `Switching to ${label}…`);
        let result: Awaited<ReturnType<Bridge["switchDriver"]>>;
        try {
          result = await this.switchDriver(target, ctx?.modelRegistry);
        } catch (error) {
          this.notifyUser(ctx, `Failed to switch driver: ${error instanceof Error ? error.message : String(error)}`, "error");
          return;
        } finally {
          finishProgress();
        }
        await this.showDoctor(ctx, result?.warning, result?.signal);
      },
    });

    this.pi.on("session_start", (event, ctx) => {
      this.clearAuthenticationReminder();
      this.ui = ctx.hasUI ? ctx.ui : undefined;
      this.sessionIds.add(this.piContextAdapter.bind(ctx.sessionManager));
      const lifetime = this.runtimeLifetime.signal;
      const autoConfigure = event.reason === "startup" && !this.startupAuthenticationStarted;
      if (autoConfigure) this.startupAuthenticationStarted = true;

      void (async () => {
        if (autoConfigure) {
          try {
            const driver = this.driver;
            const authPath = path.join(getAgentDir(), "auth.json");
            const original = readStoredCredential("agy", authPath);
            try {
              await this.authentication.detect(lifetime);
            } catch (error) {
              if (lifetime.aborted) return;
              debugLog("auth", "Startup authentication check failed:", error);
            }
            if (lifetime.aborted) return;
            await synchronizeAgyAuthentication(this.authentication, driver.id, authPath, lifetime, original);
            if (lifetime.aborted) return;
            if (this.authentication.status === "unauthenticated") {
              const message = "Antigravity is not signed in. Run /login and select Antigravity [pi-agy-bridge].";
              if (ctx.hasUI) {
                this.clearAuthenticationReminder();
                const dismiss = this.progressStatus.show(ctx.ui, message);
                const timer = setTimeout(() => {
                  if (this.authenticationReminder?.timer === timer) this.clearAuthenticationReminder();
                }, 8000);
                timer.unref?.();
                this.authenticationReminder = { dismiss, timer };
              } else {
                this.pi.sendMessage({ customType: "pi-agy-bridge:auth", content: message, display: true }, { triggerTurn: false });
              }
            }
          } catch (error) {
            debugLog("auth", `${this.driver.label} startup auto-configuration skipped:`, error);
          }
        }
        if (lifetime.aborted) return;

        try {
          await ctx.modelRegistry.refresh({ providers: ["agy"], allowNetwork: true });
        } catch (error) {
          debugLog("discovery", `${this.driver.label} background model refresh failed:`, error);
        }
      })();
    });
    this.pi.on("session_shutdown", async () => {
      this.clearAuthenticationReminder();
      this.progressStatus.clear();
      this.installationProgress.clear();
      this.driver.onInstallationProgress = undefined;
      this.ui = undefined;
      this.lifetime.abort(new Error("Antigravity bridge session ended"));
      this.authentication.close();
      this.runtimeLifetime.abort(new Error(`${this.driver.label} bridge session ended`));
      await this.liveSessions.disposeAll();
      this.piContextAdapter.clear();
      this.sessionIds.clear();
    });

    this.registerProvider();
  }

  private registerProvider(models?: readonly AnyModel[]): void {
    const driver = this.driver;
    this.models = (models ?? driver.initialModels).map((model) => ({
      ...model,
      provider: "agy",
      api: model.api ?? "agy",
      baseUrl: model.baseUrl ?? "agy",
      type: model.type ?? "chat",
    })) as AnyModel[];

    const stream = (model: Model<any>, context: Context, options?: SimpleStreamOptions) => {
      const oauthEnvironment = getAgyBridgeAuthEnvironment(options?.apiKey);
      const env = { ...options?.env, ...oauthEnvironment };
      if (env.AGY_BRIDGE_ENABLED !== "1") {
        const adapter = new PiRuntimeOutput({ model: model.id, provider: "agy" });
        adapter.handleTermination("error", `${this.driver.label} disabled in Pi`);
        return adapter.stream;
      }
      const signal = options?.signal
        ? AbortSignal.any([options.signal, this.runtimeLifetime.signal])
        : this.runtimeLifetime.signal;
      return streamProvider(model, context, { ...options, env, signal }, this);
    };

    debugLog("provider", "Registering bridge provider", { driver: driver.id });
    this.pi.registerProvider({
      id: "agy",
      name: "Antigravity [pi-agy-bridge]",
      baseUrl: "agy",
      auth: {
        oauth: {
          ...this.authentication.oauth,
          login: async (interaction) => {
            const credential = await this.authentication.oauth.login(interaction);
            this.clearAuthenticationReminder();
            return credential;
          },
        },
        apiKey: this.authentication.method,
      },
      getModels: () => this.models.filter((model) => isModelType(model, "chat")),
      getAllModels: () => this.models,
      filterModels: (catalog, credential) => isAgyBridgeEnabled(credential, driver.id) ? catalog : [],
      filterAllModels: (catalog, credential) => isAgyBridgeEnabled(credential, driver.id) ? catalog : [],
      refreshModels: async (context) => {
        const signal = AbortSignal.any([context.signal, this.runtimeLifetime.signal]);
        if (signal.aborted || driver !== this.driver) return;

        if (context.stored && models === undefined) {
          const restored = restoreStoredAgyModels(context.stored.models);
          if (restored.length > 0) {
            const accepted = await context.publish({ update: () => { if (!signal.aborted) this.models = restored; } });
            if (!accepted) return;
          }
        }
        if (!context.allowNetwork || signal.aborted) return;

        try {
          const discovered = await driver.discoverModels(signal);
          if (signal.aborted || discovered === undefined) return;
          await context.publish({
            persist: { models: discovered },
            update: () => {
              if (signal.aborted) return;
              this.models = discovered;
              this.discoveryError = undefined;
            },
          });
        } catch (error) {
          if (signal.aborted) throw error;
          this.discoveryError = {
            time: new Date().toISOString(),
            message: error instanceof Error ? error.message : String(error),
          };
          debugLog("models", "Model refresh failed; retaining cached models:", error);
        }
      },
      stream: (model, context, options) => stream(model, context, options as SimpleStreamOptions),
      streamSimple: stream,
    });
  }
}

export function registerAgyProvider(pi: ExtensionAPI): void {
  new Bridge(pi).start();
}
