import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { AGY_APP_DATA_DIR, resolveGeminiHome } from "../../src/extension/drivers/cwd.ts";
import { isAuthRequiredError } from "../../src/extension/drivers/cli/auth.ts";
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

export class LiveSkipError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "LiveSkipError";
  }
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
  "\\b(?:RESOURCE_EXHAUSTED|UNAVAILABLE|OVERLOADED|RATE_LIMIT_EXCEEDED)\\b",
  "\\b(?:rate[- ]limit(?:ed)?|too many requests|quota exceeded|insufficient_quota|out of budget|monthly usage limit reached|GoUsageLimitError|FreeUsageLimitError|overloaded|service unavailable|model is overloaded|capacity|temporarily unavailable)\\b",
].join("|"), "i");

export function classifyLiveOutcome(
  error: unknown,
  options: { homeDir?: string; geminiHome?: string } = {},
): { status: Exclude<LiveCheckStatus, "PASS">; reason: string } {
  if (error instanceof LiveSkipError) {
    return { status: "SKIP", reason: redactSensitiveText(error.message, options) };
  }
  if (error instanceof LiveInconclusiveError) {
    return { status: "INCONCLUSIVE", reason: redactSensitiveText(error.message, options) };
  }

  const { messages, codes, instances } = collectErrorChain(error);
  const combined = messages.join("\n");
  const primary = messages[0] ?? String(error);

  for (const item of instances) {
    if (item instanceof AuthenticationRequiredError || isAuthRequiredError(item)) {
      return { status: "SKIP", reason: redactSensitiveText(primary, options) };
    }
    if (item instanceof CompatibilityError && item.code === "BINARY_NOT_FOUND") {
      return { status: "SKIP", reason: redactSensitiveText(primary, options) };
    }
  }

  if (MISSING_AGY_RE.test(combined)) {
    return { status: "SKIP", reason: redactSensitiveText(primary, options) };
  }

  if (AUTH_REQUIRED_RE.test(combined)) {
    return { status: "SKIP", reason: redactSensitiveText(primary, options) };
  }

  if (
    SANDBOX_PERMISSION_RE.test(combined) ||
    ((codes.includes("EPERM") || codes.includes("EACCES")) &&
      /(?:\blisten\b|\bbind\b|\.gemini|pi-agy-bridge-live-|\.sock\b|\/pab-\d+\/)/i.test(combined))
  ) {
    const matchedLine = combined
      .split(/[\r\n]+/)
      .map((line) => line.trim())
      .find((line) => SANDBOX_PERMISSION_RE.test(line));
    const reason = matchedLine && !primary.includes(matchedLine)
      ? `${primary} (${matchedLine})`
      : primary;
    return { status: "SKIP", reason: redactSensitiveText(reason, options) };
  }

  if (INCONCLUSIVE_RE.test(combined)) {
    return { status: "INCONCLUSIVE", reason: redactSensitiveText(primary, options) };
  }

  return { status: "FAIL", reason: redactSensitiveText(primary, options) };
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
