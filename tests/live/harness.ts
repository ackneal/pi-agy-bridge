import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import type { AssistantMessage, ToolCall, Usage } from "@earendil-works/pi-ai";
import type { RuntimeEvent } from "../../src/extension/drivers/types.ts";
import { AGY_APP_DATA_DIR, resolveGeminiHome } from "../../src/extension/drivers/cwd.ts";
import { comparePluginAssets, readPluginManifest } from "../../src/extension/discovery/plugin-install.ts";
import { isAuthRequiredError } from "../../src/extension/drivers/cli/auth.ts";
import { PreparationCleanupError } from "../../src/extension/drivers/cli/session.ts";
import { splitPromptUsage } from "../../src/extension/provider/usage-accounting.ts";
import type { LiveSession } from "../../src/extension/session/session.ts";
import { AuthenticationRequiredError, CompatibilityError } from "../../src/extension/shared/types.ts";

export type LiveCheckStatus = "PASS" | "FAIL" | "INCONCLUSIVE" | "SKIP";

export interface LiveCheckResult {
  id: string;
  name: string;
  status: LiveCheckStatus;
  durationMs: number;
  detail?: string;
}

export interface LiveSuiteSummary {
  agyVersion: string;
  model: string;
  durationMs: number;
  results: readonly LiveCheckResult[];
}

export const LIVE_OPT_IN_SKIP_MESSAGE =
  "SKIP: Set AGY_LIVE_TEST=1 to run live agy acp compatibility verification.";

const FORBIDDEN_APP_DATA_DIRS = new Set([
  "",
  ".",
  "..",
  "antigravity-cli",
  AGY_APP_DATA_DIR,
]);

export function isLiveTestOptedIn(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AGY_LIVE_TEST === "1";
}

export function resolveLiveLogPath(
  runId: string,
  env: NodeJS.ProcessEnv = process.env,
  tmpDir: string = os.tmpdir(),
  now: Date = new Date(),
): string | undefined {
  const configured = env.AGY_LIVE_LOG?.trim();
  if (!configured) return undefined;

  const normalized = configured.toLowerCase();
  if (normalized === "0" || normalized === "false" || normalized === "off") return undefined;

  if (normalized === "1" || normalized === "true" || normalized === "auto") {
    const sanitized = runId.trim();
    if (!/^[A-Za-z0-9_-]+$/.test(sanitized)) {
      throw new Error(`Invalid live test run ID: ${JSON.stringify(runId)}`);
    }
    const stamp = now.toISOString().replaceAll(":", "-").replace(/\.\d+Z$/, "Z");
    return path.join(path.resolve(tmpDir), `pi-agy-bridge-live-${stamp}-${sanitized}.log`);
  }

  return path.resolve(configured);
}

export function createIsolatedAppDataDir(runId: string = randomBytes(6).toString("hex")): string {
  const sanitized = runId.trim();
  if (!/^[A-Za-z0-9_-]+$/.test(sanitized)) {
    throw new Error(`Invalid live test run ID: ${JSON.stringify(runId)}`);
  }
  const appDataDir = `pi-agy-bridge-live-${sanitized}`;
  assertSafeIsolatedAppDataDir(appDataDir);
  return appDataDir;
}

export function assertSafeIsolatedAppDataDir(appDataDir: string): void {
  if (typeof appDataDir !== "string" || !appDataDir.startsWith("pi-agy-bridge-live-")) {
    throw new Error(`Refusing unsafe live test appDataDir: ${JSON.stringify(appDataDir)}`);
  }
  if (
    FORBIDDEN_APP_DATA_DIRS.has(appDataDir) ||
    path.isAbsolute(appDataDir) ||
    appDataDir.includes("/") ||
    appDataDir.includes("\\") ||
    appDataDir.includes("\0") ||
    !/^[A-Za-z0-9._-]+$/.test(appDataDir) ||
    appDataDir === "pi-agy-bridge-live-"
  ) {
    throw new Error(`Refusing unsafe live test appDataDir: ${JSON.stringify(appDataDir)}`);
  }
}

export async function removeIsolatedAppDataDir(
  appDataDir: string,
  geminiHome: string = resolveGeminiHome(),
): Promise<string> {
  assertSafeIsolatedAppDataDir(appDataDir);

  const resolvedHome = path.resolve(geminiHome);
  const target = path.resolve(resolvedHome, appDataDir);
  const relative = path.relative(resolvedHome, target);
  if (
    !relative ||
    relative !== appDataDir ||
    relative.startsWith("..") ||
    path.isAbsolute(relative) ||
    FORBIDDEN_APP_DATA_DIRS.has(path.basename(target))
  ) {
    throw new Error(`Refusing to delete path outside isolated appDataDir: ${target}`);
  }

  await fs.rm(target, { recursive: true, force: true });
  return target;
}

export async function removeTempWorkspace(workspaceDir: string, tmpRoot: string = os.tmpdir()): Promise<void> {
  const resolvedRoot = path.resolve(tmpRoot);
  const resolvedTarget = path.resolve(workspaceDir);
  const relative = path.relative(resolvedRoot, resolvedTarget);
  if (
    !relative ||
    relative.startsWith("..") ||
    path.isAbsolute(relative) ||
    !path.basename(resolvedTarget).startsWith("pi-agy-bridge-live-ws-")
  ) {
    throw new Error(`Refusing to delete non-isolated workspace directory: ${workspaceDir}`);
  }

  await fs.rm(resolvedTarget, { recursive: true, force: true });
}

export async function createLiveBrokerRoot(): Promise<{ root: string; remove: () => Promise<void> }> {
  const uid = process.getuid?.();
  if (uid === undefined) throw new LiveSkipError("Live broker isolation requires a POSIX runtime.");

  // AF_UNIX allows 103 bytes plus NUL on macOS. Include the broker's UID, PID and nonce.
  const socketSuffix = path.join("pab-live-XXXXXX", `pab-${uid}`, `${process.pid}-000000000000.sock`);
  const temporaryRoot = os.tmpdir();
  const parent = Buffer.byteLength(path.join(temporaryRoot, socketSuffix)) <= 103 ? temporaryRoot : "/tmp";
  const root = await fs.mkdtemp(path.join(parent, "pab-live-"));
  return { root, remove: () => fs.rm(root, { recursive: true, force: true }) };
}

export class LiveSkipError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "LiveSkipError";
  }
}

export const LIVE_PLUGIN_SKIP_MESSAGE =
  "Install or refresh the bridge plugin from this checkout before running live verification. The live runner does not install plugins.";

export async function requireInstalledLivePlugin(pluginDir: string, homeDir = os.homedir()): Promise<void> {
  const manifest = await readPluginManifest(path.join(pluginDir, "plugin.json"));
  if (!manifest || !/^[A-Za-z0-9_-]+$/.test(manifest.name)) {
    throw new Error("Live runner requires a valid source plugin manifest");
  }

  // Match the production installer location, even when GEMINI_HOME is overridden.
  const installedDir = path.join(homeDir, ".gemini", "config", "plugins", manifest.name);
  try {
    if (await comparePluginAssets(pluginDir, installedDir) === "exact") return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "EACCES" && code !== "EPERM") throw error;
  }
  throw new LiveSkipError(LIVE_PLUGIN_SKIP_MESSAGE);
}

export class LiveCleanupError extends Error {}

export class LiveScenarioError extends Error {}

export function liveRoundCalls(
  assistant: Pick<AssistantMessage, "stopReason" | "errorMessage" | "content">,
  turnEvents: readonly RuntimeEvent[],
  roundsRemaining: number,
): ToolCall[] {
  if (assistant.stopReason === "stop") return [];
  if (assistant.stopReason === "error") {
    const completion = turnEvents.find((event) => event.type === "complete");
    const cause = completion?.reason === "error" ? completion.cause ?? completion.error : undefined;
    throw new Error(assistant.errorMessage ?? "Assistant turn failed", { cause });
  }
  if (assistant.stopReason !== "toolUse") throw new LiveScenarioError("The assistant turn did not finish.");
  if (roundsRemaining <= 0) throw new LiveScenarioError("The assistant exceeded the tool round limit.");

  const calls = assistant.content.filter((block): block is ToolCall => block.type === "toolCall");
  if (!calls.length) throw new LiveScenarioError("The assistant requested tool use without a call.");
  return calls;
}

export function verifyHandoffUsage(observed: {
  runtimeEvents: readonly RuntimeEvent[];
  finalAssistant: Pick<AssistantMessage, "usage">;
  accountingUsages: readonly Usage[];
}): number {
  let lastContextTokens: number | undefined;
  for (const event of observed.runtimeEvents) {
    if (event.type !== "usage") continue;
    if (!Number.isFinite(event.usage.totalTokens) || event.usage.totalTokens < 0) {
      throw new LiveScenarioError("Invalid context usage after tool handoff.");
    }
    lastContextTokens = event.usage.totalTokens;
  }
  if (lastContextTokens !== undefined && lastContextTokens <= 0) {
    throw new LiveScenarioError("Invalid context usage after tool handoff.");
  }

  const accounting = observed.runtimeEvents.find((event) => event.type === "accounting");
  if (!accounting || !Number.isFinite(accounting.usage.totalTokens) || accounting.usage.totalTokens <= 0) {
    throw new LiveScenarioError("No positive prompt accounting was observed after tool handoff.");
  }
  const last = accounting.lastCallUsage;
  const remainder = last && splitPromptUsage(accounting.usage, last);
  if (!last || !remainder) throw new LiveScenarioError("Missing or inconsistent last-call usage after tool handoff.");

  // Pi estimates costs separately, but the token breakdown must survive unchanged.
  for (const field of ["totalTokens", "input", "output", "cacheRead", "cacheWrite", "reasoning", "cacheWrite1h"] as const) {
    const earlier = observed.accountingUsages.reduce((sum, usage) => sum + (usage[field] ?? 0), 0);
    if ((observed.finalAssistant.usage[field] ?? 0) !== (last[field] ?? 0) || earlier !== (remainder[field] ?? 0)) {
      throw new LiveScenarioError("The assistant and earlier calls did not match the prompt accounting split.");
    }
  }
  return accounting.usage.totalTokens;
}

export function createRebuildProbe() {
  const historyToken = `REBUILD_CANARY_${randomBytes(8).toString("hex")}`;
  const requestToken = `REQUEST_${randomBytes(8).toString("hex")}`;
  return {
    historyToken,
    request: `Reply with the exact REBUILD_CANARY_<hex> from recent context and this request token: ${requestToken}`,
    verify(answer: string) {
      if (!answer.includes(historyToken)) throw new LiveScenarioError("The rebuilt turn did not recall the history token.");
      if (!answer.includes(requestToken)) throw new LiveScenarioError("The rebuilt turn did not return the latest request token.");
    },
  };
}

export function verifySwatches(
  observed: { toolCallsExecuted: readonly { name: string }[]; finalAssistant: { stopReason: string }; assistantText: string },
  first: string,
  second: string,
): void {
  if (!observed.toolCallsExecuted.some(({ name }) => name === "get_second_swatch")) {
    throw new LiveScenarioError("The image tool was not called.");
  }
  if (observed.finalAssistant.stopReason !== "stop") throw new LiveScenarioError("The image turn did not finish.");

  const colors = observed.assistantText.trim().toLowerCase().split(/\s*,\s*/);
  if (colors.length !== 2 || colors[0] !== first || colors[1] !== second) {
    throw new LiveScenarioError("Expected exactly the prompt and tool swatch colors in order.");
  }
}

export class LiveDisposalAudit {
  private readonly failures = new Map<LiveSession, unknown[]>();
  private readonly disposers = new Set<() => Promise<void>>();

  trackCleanup(fn: () => Promise<void>): void {
    this.disposers.add(fn);
  }

  trackDiscovery(dispose: () => Promise<void>): () => Promise<void> {
    let pending: Promise<void> | undefined;
    const cleanup = () => pending ??= runLiveCleanup({ "ACP discovery connection": dispose });
    this.trackCleanup(cleanup);
    return cleanup;
  }

  async observePreparation<T>(session: LiveSession, preparation: Promise<T>): Promise<T> {
    try {
      return await preparation;
    } catch (error) {
      if (!(error instanceof PreparationCleanupError)) throw error;

      this.recordFailure(session, error);
      throw new LiveCleanupError("Live cleanup failed: ACP preparation.", { cause: error });
    }
  }

  async disposeAll(sessions: () => Promise<void>): Promise<void> {
    const tasks = Object.fromEntries([...this.disposers].map((fn, index) => [`tracked teardown ${index + 1}`, fn]));
    this.disposers.clear();
    try {
      await runLiveCleanup({ sessions, ...tasks });
    } finally {
      this.assertSuccess();
    }
  }

  recordFailure = (session: LiveSession, error?: unknown): void => {
    const list = this.failures.get(session) ?? [];
    if (error !== undefined) list.push(error);
    this.failures.set(session, list);
  };

  getFailures(): readonly { sessionId: string; errors: readonly unknown[] }[] {
    return [...this.failures.entries()].map(([session, errors]) => ({
      sessionId: session.piSessionId,
      errors: [...errors],
    }));
  }

  assertSuccess(session?: LiveSession): void {
    if (session ? this.failures.has(session) : this.failures.size > 0) {
      const causes = session ? (this.failures.get(session) ?? []) : [...this.failures.values()].flat();
      const cause = causes.length === 1
        ? causes[0]
        : causes.length > 1
          ? new AggregateError(causes, "Session disposal failed")
          : undefined;
      throw new LiveCleanupError(
        "Live cleanup failed: ACP process or Pi MCP broker.",
        cause !== undefined ? { cause } : undefined,
      );
    }
  }
}

export async function findOffloadedPayload(
  geminiHome: string,
  appDataDir: string,
  conversationId: string,
  payload: string,
): Promise<string | undefined> {
  assertSafeIsolatedAppDataDir(appDataDir);
  if (!/^[A-Za-z0-9_-]+$/.test(conversationId) || !payload) return undefined;

  try {
    const steps = path.join(await fs.realpath(geminiHome), appDataDir, "brain", conversationId, ".system_generated", "steps");
    if (await fs.realpath(steps) !== steps) return undefined;
    const entries = await fs.readdir(steps, { recursive: true, withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const file = path.join(entry.parentPath, entry.name);
      if ((await fs.readFile(file)).includes(payload)) return file;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return undefined;
}

export async function runLiveCleanup(tasks: Record<string, () => Promise<unknown>>): Promise<void> {
  const entries = Object.entries(tasks);
  const results = await Promise.allSettled(entries.map(async ([, task]) => task()));
  const failed = entries.filter((_, index) => results[index]?.status === "rejected").map(([name]) => name);
  if (failed.length > 0) throw new LiveCleanupError(`Live cleanup failed: ${failed.join(", ")}.`);
}

export async function waitForCancellationCleanup(
  cleanup: Promise<void>,
  timeoutMs: number,
  timeoutMessage = "Cancelled ACP prompt cleanup exceeded its deadline.",
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new LiveCleanupError(timeoutMessage)), timeoutMs);
  });
  try {
    await Promise.race([cleanup, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export async function finishLiveCleanup(
  dispose: () => Promise<void>,
  remove: () => Promise<void>,
  timeoutMs: number,
): Promise<void> {
  await waitForCancellationCleanup(dispose(), timeoutMs, "Live shutdown exceeded its deadline; temporary resources were retained.");
  await remove();
}

export class LiveInconclusiveError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "LiveInconclusiveError";
  }
}

function collectErrorChain(error: unknown): {
  messages: string[];
  codes: string[];
  instances: unknown[];
} {
  const messages: string[] = [];
  const codes: string[] = [];
  const instances: unknown[] = [];
  const seen = new Set<unknown>();
  const queue: unknown[] = [error];

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined || current === null) continue;
    if (typeof current === "object") {
      if (seen.has(current)) continue;
      seen.add(current);
    }
    instances.push(current);

    if (typeof current === "string") {
      messages.push(current);
      continue;
    }

    if (current instanceof Error) {
      if (current.message) messages.push(current.message);
      const record = current as NodeJS.ErrnoException & {
        stdout?: unknown;
        stderr?: unknown;
        data?: unknown;
        errors?: unknown[];
      };
      if (typeof record.code === "string" || typeof record.code === "number") {
        codes.push(String(record.code));
      }
      if (typeof record.stdout === "string" && record.stdout) messages.push(record.stdout);
      if (typeof record.stderr === "string" && record.stderr) messages.push(record.stderr);
      if (record.data !== undefined) queue.push(record.data);
      if (record.cause !== undefined) queue.push(record.cause);
      if (Array.isArray(record.errors)) queue.push(...record.errors);
      continue;
    }

    if (typeof current === "object") {
      const record = current as Record<string, unknown>;
      for (const key of ["message", "details", "reason", "error", "stdout", "stderr"]) {
        const value = record[key];
        if (typeof value === "string" && value) messages.push(value);
        else if (value && typeof value === "object") queue.push(value);
      }
      if (typeof record.code === "string" || typeof record.code === "number") {
        codes.push(String(record.code));
      }
    } else {
      messages.push(String(current));
    }
  }

  return { messages, codes, instances };
}

const MISSING_AGY_RE =
  /\b(?:agy(?:[^\n]*?)not found|executable[^\n]*?not found|BINARY_NOT_FOUND|spawn [^\s]*agy ENOENT)\b/i;

const AUTH_REQUIRED_RE =
  /\b(?:authentication required|not authenticated|unauthenticated|login required|run \/login|sign in|open the following link to authenticate)\b/i;

const SANDBOX_PERMISSION_RE = new RegExp([
  "\\b(?:listen|bind|connect)\\s+(?:tcp\\b[^\\n]*?:\\s*)?(?:EPERM|EACCES)\\b",
  "\\blisten\\s+tcp\\b[^\\n]*?(?:bind:\\s*)?(?:operation not permitted|permission denied)",
  "\\b(?:EPERM|EACCES):\\s*(?:operation not permitted|permission denied),?\\s*(?:listen|bind|mkdir|open|scandir|stat|unlink|rmdir|rename|copyfile|chmod)\\b",
  "(?:\\.gemini|pi-agy-bridge-live-|/pab-\\d+/)[^\\n]*?(?:EPERM|EACCES|operation not permitted|permission denied)",
  "(?:EPERM|EACCES|operation not permitted|permission denied)[^\\n]*?(?:\\.gemini|pi-agy-bridge-live-|\\.sock\\b|/pab-\\d+/)",
].join("|"), "i");

const INCONCLUSIVE_RE = new RegExp([
  "\\b(?:HTTP\\s*)?(?:429|503)\\b",
  "\\b(?:RESOURCE_EXHAUSTED|OVERLOADED|RATE_LIMIT_EXCEEDED)\\b",
  "\\b(?:rate[- ]limit(?:ed)?|too many requests|quota exceeded|insufficient_quota|out of budget|monthly usage limit reached|GoUsageLimitError|FreeUsageLimitError|overloaded|service unavailable|model is overloaded|capacity|temporarily unavailable)\\b",
].join("|"), "i");

export function classifyLiveOutcome(
  error: unknown,
): { status: Exclude<LiveCheckStatus, "PASS">; reason: string } {
  if (error instanceof LiveCleanupError || error instanceof LiveScenarioError) {
    return { status: "FAIL", reason: error.message };
  }
  if (error instanceof LiveSkipError) return { status: "SKIP", reason: redactSensitiveText(error.message) };
  if (error instanceof LiveInconclusiveError) {
    return { status: "INCONCLUSIVE", reason: redactSensitiveText(error.message) };
  }

  // Use diagnostics to classify the result, not as output. Unknown secrets are not safely redactable.
  const { messages, codes, instances } = collectErrorChain(error);
  const combined = messages.join("\n");
  if (instances.some((item) => item instanceof AggregateError && /cleanup failed/i.test(item.message))) {
    return { status: "FAIL", reason: "Antigravity resource cleanup failed." };
  }
  if (codes.includes("ERR_ASSERTION")) {
    return { status: "FAIL", reason: "Scenario assertion failed; raw output withheld." };
  }
  if (MISSING_AGY_RE.test(combined) || instances.some((item) =>
    item instanceof CompatibilityError && item.code === "BINARY_NOT_FOUND")) {
    return { status: "SKIP", reason: "Antigravity CLI executable not found." };
  }
  if (AUTH_REQUIRED_RE.test(combined) || instances.some((item) =>
    item instanceof AuthenticationRequiredError || isAuthRequiredError(item))) {
    return { status: "SKIP", reason: "Sign in to Antigravity CLI before running live verification." };
  }
  if (
    SANDBOX_PERMISSION_RE.test(combined) ||
    ((codes.includes("EPERM") || codes.includes("EACCES")) &&
      /(?:\blisten\b|\bbind\b|\.gemini|pi-agy-bridge-live-|\.sock\b|\/pab-\d+\/)/i.test(combined))
  ) {
    return { status: "SKIP", reason: "Antigravity could not access files or local sockets in this environment." };
  }
  if (INCONCLUSIVE_RE.test(combined) || codes.includes("UNAVAILABLE") || /(?:^|\b(?:code|status)\s*[:=]\s*)UNAVAILABLE\b/m.test(combined)) {
    return { status: "INCONCLUSIVE", reason: "Antigravity quota, rate, or availability limit." };
  }

  return { status: "FAIL", reason: "Unexpected live runner or Antigravity error; raw diagnostics withheld." };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function redactSensitiveText(
  input: string,
  options: { homeDir?: string; geminiHome?: string } = {},
): string {
  let output = input;

  // OAuth / Google authorization URLs before token rules so query parameters stay intact for matching.
  output = output.replace(
    /https?:\/\/[^\s"'<>)*(]+?(?:oauth2?\/[^\s"'<>)*(]*|[?&](?:access_token|refresh_token|id_token|code|client_secret|token)=[^\s"'<>)*(]*)/gi,
    "[REDACTED_OAUTH_URL]",
  );

  // Authorization: Bearer <token>
  output = output.replace(
    /\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi,
    "$1[REDACTED]",
  );

  // Google OAuth2 access tokens (ya29.*)
  output = output.replace(/\bya29\.[A-Za-z0-9._-]+/g, "ya29.[REDACTED]");

  // Google API keys (AIza*)
  output = output.replace(/\bAIza[0-9A-Za-z_-]{10,}/g, "AIza[REDACTED]");

  const homeDir = (options.homeDir ?? os.homedir()).trim().replace(/[/\\]+$/, "");
  const geminiHome = (options.geminiHome ?? resolveGeminiHome()).trim().replace(/[/\\]+$/, "");
  if (geminiHome.length > 1) {
    output = output.replace(new RegExp(escapeRegExp(geminiHome), "g"), "$GEMINI_HOME");
  }
  if (homeDir.length > 1) {
    output = output.replace(new RegExp(escapeRegExp(homeDir), "g"), "~");
  }

  return output;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC32_TABLE[(crc ^ buffer[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);

  const crcInput = Buffer.concat([typeBytes, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(crcInput), 0);

  return Buffer.concat([length, typeBytes, data, crc]);
}

export function createSolidPng(
  width: number,
  height: number,
  rgb: readonly [number, number, number],
): Buffer {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new Error(`Invalid PNG dimensions: ${width}x${height}`);
  }
  const [r, g, b] = rgb;
  for (const channel of [r, g, b]) {
    if (!Number.isInteger(channel) || channel < 0 || channel > 255) {
      throw new Error(`Invalid RGB channel value: ${channel}`);
    }
  }

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = 2; // Truecolor RGB
  ihdr[10] = 0; // Compression method
  ihdr[11] = 0; // Filter method
  ihdr[12] = 0; // Interlace method

  const rowStride = 1 + width * 3;
  const raw = Buffer.alloc(rowStride * height);
  for (let y = 0; y < height; y++) {
    const rowOffset = y * rowStride;
    raw[rowOffset] = 0; // Filter type 0 (None)
    for (let x = 0; x < width; x++) {
      const pixelOffset = rowOffset + 1 + x * 3;
      raw[pixelOffset] = r;
      raw[pixelOffset + 1] = g;
      raw[pixelOffset + 2] = b;
    }
  }

  const compressed = zlib.deflateSync(raw);
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

export function createSolidPngBase64(
  width: number,
  height: number,
  rgb: readonly [number, number, number],
): string {
  return createSolidPng(width, height, rgb).toString("base64");
}

function formatDuration(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;
}

export function computeExitCode(results: readonly Pick<LiveCheckResult, "status">[]): 0 | 1 {
  return results.some((result) => result.status === "FAIL") ? 1 : 0;
}

export function formatLiveSummaryTable(
  summary: LiveSuiteSummary,
  options: { homeDir?: string } = {},
): string {
  const counts: Record<LiveCheckStatus, number> = {
    PASS: 0,
    FAIL: 0,
    INCONCLUSIVE: 0,
    SKIP: 0,
  };
  for (const result of summary.results) {
    counts[result.status]++;
  }

  const rows = summary.results.map((result) => ({
    id: result.id,
    name: result.name,
    status: result.status,
    duration: formatDuration(result.durationMs),
    detail: result.detail ? redactSensitiveText(result.detail, options).replace(/\s+/g, " ").trim() : "",
  }));

  const idWidth = Math.max(2, ...rows.map((row) => row.id.length));
  const nameWidth = Math.max(8, ...rows.map((row) => row.name.length));
  const statusWidth = Math.max(6, ...rows.map((row) => row.status.length));
  const durationWidth = Math.max(8, ...rows.map((row) => row.duration.length));

  const lines: string[] = [
    "Antigravity ACP Live Compatibility Summary",
    `  agy version : ${redactSensitiveText(summary.agyVersion, options)}`,
    `  model       : ${redactSensitiveText(summary.model, options)}`,
    `  duration    : ${formatDuration(summary.durationMs)}`,
    "",
    `  ${"#".padEnd(idWidth)}  ${"Scenario".padEnd(nameWidth)}  ${"Status".padEnd(statusWidth)}  ${"Duration".padStart(durationWidth)}  Detail`,
    `  ${"-".repeat(idWidth)}  ${"-".repeat(nameWidth)}  ${"-".repeat(statusWidth)}  ${"-".repeat(durationWidth)}  ------`,
  ];

  for (const row of rows) {
    const base = `  ${row.id.padEnd(idWidth)}  ${row.name.padEnd(nameWidth)}  ${row.status.padEnd(statusWidth)}  ${row.duration.padStart(durationWidth)}`;
    lines.push(row.detail ? `${base}  ${row.detail}` : base);
  }

  lines.push(
    "",
    `Totals: ${summary.results.length} checks | PASS=${counts.PASS} FAIL=${counts.FAIL} INCONCLUSIVE=${counts.INCONCLUSIVE} SKIP=${counts.SKIP}`,
  );

  return lines.join("\n");
}
