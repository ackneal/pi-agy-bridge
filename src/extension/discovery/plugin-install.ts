import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { debugLog } from "../shared/debug.ts";
import { resolveAgyExecutable } from "../runtime/version.ts";

const execFileAsync = promisify(execFile);
let pluginInstallQueue: Promise<void> = Promise.resolve();

export const DEFAULT_AGY_PLUGIN_DIR = fileURLToPath(new URL("../../../plugin", import.meta.url));

export { resolveMcpEntrypoint } from "../bridge/mcp-launch.ts";

export function buildCliProcessEnvironment(): NodeJS.ProcessEnv {
  return {
    PI_AGY_BRIDGE_RECOVERY: "1",
    PI_AGY_BRIDGE_HOOK_RUNTIME: process.execPath,
  };
}

export function ensureAgyPluginInstalled(
  agyPath?: string,
  pluginDir: string = DEFAULT_AGY_PLUGIN_DIR
): Promise<void> {
  const installation = pluginInstallQueue.then(() => installPlugin(agyPath, pluginDir));
  // Keep later requests runnable; the caller still receives the original rejection.
  pluginInstallQueue = installation.catch(() => {});
  return installation;
}

type PluginAssetMatch = "exact" | "extra" | "stale";

export async function comparePluginAssets(sourceDir: string, targetDir: string): Promise<PluginAssetMatch> {
  async function compare(source: string, target: string): Promise<PluginAssetMatch> {
    const [expected, actual] = await Promise.all([fs.lstat(source), fs.lstat(target)]);
    if (expected.isFile() && actual.isFile()) {
      const [bundled, installed] = await Promise.all([fs.readFile(source), fs.readFile(target)]);
      return bundled.equals(installed) ? "exact" : "stale";
    }
    if (!expected.isDirectory() || !actual.isDirectory()) return "stale";

    const [entries, installed] = await Promise.all([fs.readdir(source), fs.readdir(target)]);
    const extras = new Set(installed);
    let match: PluginAssetMatch = "exact";
    for (const entry of entries) {
      if (!extras.delete(entry)) return "stale";
      const child = await compare(path.join(source, entry), path.join(target, entry));
      if (child === "stale") return "stale";
      if (child === "extra") match = "extra";
    }

    // Only the legacy bridge config warrants replacing an otherwise current tree.
    if (source === sourceDir && extras.has("mcp_config.json")) return "stale";
    return extras.size ? "extra" : match;
  }

  return compare(sourceDir, targetDir);
}

async function installPlugin(agyPath: string | undefined, pluginDir: string): Promise<void> {
  const sourceDir = path.resolve(pluginDir);
  const sourceManifest = await readPluginManifest(path.join(sourceDir, "plugin.json"));
  if (!sourceManifest) throw new Error(`Antigravity CLI plugin manifest not found: ${sourceDir}`);

  const targetDir = path.join(os.homedir(), ".gemini", "config", "plugins", sourceManifest.name);
  const installedManifest = await readPluginManifest(path.join(targetDir, "plugin.json"));
  if (installedManifest?.version === sourceManifest.version && await comparePluginAssets(sourceDir, targetDir) !== "stale") return;

  if (!installedManifest) {
    await installWithAgy(resolveAgyExecutable(agyPath), sourceDir);
  }

  await synchronizePlugin(sourceDir, targetDir);
  debugLog(
    "plugin",
    installedManifest
      ? `Antigravity CLI plugin "${sourceManifest.name}" updated to ${sourceManifest.version} in ${targetDir}`
      : `Antigravity CLI plugin "${sourceManifest.name}" installed at ${targetDir}`
  );
}

async function installWithAgy(executable: string, sourceDir: string): Promise<void> {
  try {
    const installation = execFileAsync(executable, ["plugin", "install", sourceDir], {
      encoding: "utf-8",
      timeout: 30000,
      killSignal: "SIGKILL",
    });
    installation.child.stdin?.end();
    await installation;
  } catch (error) {
    throw new Error(`Antigravity CLI plugin installation failed: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
}

async function synchronizePlugin(sourceDir: string, targetDir: string): Promise<void> {
  const temporaryDir = `${targetDir}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  await fs.mkdir(path.dirname(targetDir), { recursive: true });

  try {
    await fs.cp(sourceDir, temporaryDir, { recursive: true });
    const backupDir = `${temporaryDir}.backup`;
    let backedUp = false;
    try {
      await fs.rename(targetDir, backupDir);
      backedUp = true;
    } catch (error) {
      if (!isNodeError(error, "ENOENT")) throw error;
    }

    try {
      await fs.rename(temporaryDir, targetDir);
    } catch (error) {
      if (backedUp) {
        try {
          await fs.rename(backupDir, targetDir);
        } catch (restoreError) {
          throw new AggregateError([error, restoreError], `Plugin update failed; the previous plugin remains at ${backupDir}`);
        }
      }
      throw error;
    }

    if (backedUp) await fs.rm(backupDir, { recursive: true, force: true });
  } finally {
    await fs.rm(temporaryDir, { recursive: true, force: true });
  }
}

export async function readPluginManifest(filePath: string): Promise<{ name: string; version: string } | undefined> {
  try {
    const value: unknown = JSON.parse(await fs.readFile(filePath, "utf-8"));
    if (!isRecord(value) || typeof value.name !== "string" || typeof value.version !== "string") {
      throw new Error(`Invalid Antigravity CLI plugin manifest: ${filePath}`);
    }
    return { name: value.name, version: value.version };
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return undefined;
    throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNodeError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === code;
}
