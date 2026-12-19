import fs from "node:fs/promises";
import path from "node:path";
import { debugLog } from "../shared/debug.ts";

async function isRealDirectory(target: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(target);
    return !stat.isSymbolicLink() && stat.isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function removeRealDirectoryTree(target: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const stat = await fs.lstat(target);
  if (stat.isSymbolicLink() || !stat.isDirectory()) return;

  if ((stat.mode & 0o700) !== 0o700) {
    await fs.chmod(target, (stat.mode & 0o777) | 0o700).catch(() => {});
  }
  for (const entry of await fs.readdir(target, { withFileTypes: true })) {
    signal?.throwIfAborted();
    const child = path.join(target, entry.name);
    const childStat = await fs.lstat(child);
    if (childStat.isSymbolicLink() || !childStat.isDirectory()) {
      await fs.unlink(child);
    } else {
      await removeRealDirectoryTree(child, signal);
    }
  }
  await fs.rmdir(target);
}

/**
 * Asynchronously removes legacy managed ACP binary caches under `<agentDir>/pi-agy-bridge/acp/`.
 * Never follows symlinks, never touches `~/.gemini/antigravity-acp/`, removes `<agentDir>/pi-agy-bridge`
 * only if empty, and swallows all errors into `debugLog`.
 */
export async function cleanupLegacyManagedAcpCache(agentDir: string, signal?: AbortSignal): Promise<void> {
  try {
    if (!agentDir?.trim() || signal?.aborted) return;
    const resolvedAgentDir = path.resolve(agentDir);
    if (!(await isRealDirectory(resolvedAgentDir))) return;

    const bridgeRoot = path.join(resolvedAgentDir, "pi-agy-bridge");
    if (!(await isRealDirectory(bridgeRoot))) return;

    const acpCacheDir = path.join(bridgeRoot, "acp");
    if (!(await isRealDirectory(acpCacheDir))) return;

    await removeRealDirectoryTree(acpCacheDir, signal);
    debugLog("cleanup", `Removed legacy managed ACP cache at ${acpCacheDir}`);

    const remaining = await fs.readdir(bridgeRoot).catch(() => ["non-empty"]);
    if (remaining.length === 0) {
      await fs.rmdir(bridgeRoot).catch(() => {});
    }
  } catch (error) {
    if (!signal?.aborted) {
      debugLog("cleanup", "Legacy managed ACP cache cleanup skipped:", error);
    }
  }
}
