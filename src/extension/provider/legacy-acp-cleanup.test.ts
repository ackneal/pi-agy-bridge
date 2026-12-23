import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { cleanupLegacyManagedAcpCache } from "./legacy-acp-cleanup.ts";

test("cleanupLegacyManagedAcpCache safely handles legacy caches, symlinks, non-empty parents, and protected paths", async (t) => {
  const cases: {
    name: string;
    setup: (root: string) => Promise<{ agentDir: string; geminiHome: string }>;
    verify: (root: string, ctx: { agentDir: string; geminiHome: string }) => Promise<void>;
    aborted?: boolean;
  }[] = [
    {
      name: "removes <agentDir>/pi-agy-bridge/acp (including read-only entries and inner symlinks without following targets) and empty parent",
      setup: async (root) => {
        const agentDir = path.join(root, "agent");
        const geminiHome = path.join(root, "gemini");
        const acpCache = path.join(agentDir, "pi-agy-bridge", "acp", "cli_mac_arm64-1.5.29");
        const protectedTarget = path.join(root, "protected.txt");
        await fs.mkdir(acpCache, { recursive: true });
        await fs.mkdir(path.join(geminiHome, "antigravity-acp"), { recursive: true });
        await fs.writeFile(path.join(geminiHome, "antigravity-acp", "keep.db"), "user-data");
        await fs.writeFile(protectedTarget, "keep-outside");
        await fs.writeFile(path.join(acpCache, "antigravity"), "binary", { mode: 0o500 });
        await fs.symlink(protectedTarget, path.join(acpCache, "link-out"));
        await fs.chmod(acpCache, 0o500);
        return { agentDir, geminiHome };
      },
      verify: async (root, { agentDir, geminiHome }) => {
        await assert.rejects(fs.lstat(path.join(agentDir, "pi-agy-bridge")));
        assert.equal(await fs.readFile(path.join(root, "protected.txt"), "utf8"), "keep-outside");
        assert.equal(await fs.readFile(path.join(geminiHome, "antigravity-acp", "keep.db"), "utf8"), "user-data");
      },
    },
    {
      name: "retains <agentDir>/pi-agy-bridge when non-empty after removing acp/",
      setup: async (root) => {
        const agentDir = path.join(root, "agent");
        const geminiHome = path.join(root, "gemini");
        await fs.mkdir(path.join(agentDir, "pi-agy-bridge", "acp", "old"), { recursive: true });
        await fs.writeFile(path.join(agentDir, "pi-agy-bridge", "other.json"), "{}");
        return { agentDir, geminiHome };
      },
      verify: async (_root, { agentDir }) => {
        await assert.rejects(fs.lstat(path.join(agentDir, "pi-agy-bridge", "acp")));
        assert.equal(await fs.readFile(path.join(agentDir, "pi-agy-bridge", "other.json"), "utf8"), "{}");
      },
    },
    {
      name: "refuses symlinked <agentDir>/pi-agy-bridge/acp without touching target",
      setup: async (root) => {
        const agentDir = path.join(root, "agent");
        const geminiHome = path.join(root, "gemini");
        const external = path.join(root, "external-acp");
        await fs.mkdir(path.join(agentDir, "pi-agy-bridge"), { recursive: true });
        await fs.mkdir(external, { recursive: true });
        await fs.writeFile(path.join(external, "important.bin"), "safe");
        await fs.symlink(external, path.join(agentDir, "pi-agy-bridge", "acp"));
        return { agentDir, geminiHome };
      },
      verify: async (root, { agentDir }) => {
        assert.equal((await fs.lstat(path.join(agentDir, "pi-agy-bridge", "acp"))).isSymbolicLink(), true);
        assert.equal(await fs.readFile(path.join(root, "external-acp", "important.bin"), "utf8"), "safe");
      },
    },
    {
      name: "refuses symlinked <agentDir>/pi-agy-bridge parent without touching target",
      setup: async (root) => {
        const agentDir = path.join(root, "agent");
        const geminiHome = path.join(root, "gemini");
        const external = path.join(root, "external-bridge");
        await fs.mkdir(agentDir, { recursive: true });
        await fs.mkdir(path.join(external, "acp"), { recursive: true });
        await fs.writeFile(path.join(external, "acp", "important.bin"), "safe");
        await fs.symlink(external, path.join(agentDir, "pi-agy-bridge"));
        return { agentDir, geminiHome };
      },
      verify: async (root) => {
        assert.equal(await fs.readFile(path.join(root, "external-bridge", "acp", "important.bin"), "utf8"), "safe");
      },
    },
    {
      name: "no-ops cleanly when absent or pre-aborted",
      aborted: true,
      setup: async (root) => {
        const agentDir = path.join(root, "agent");
        const geminiHome = path.join(root, "gemini");
        await fs.mkdir(path.join(agentDir, "pi-agy-bridge", "acp"), { recursive: true });
        await fs.writeFile(path.join(agentDir, "pi-agy-bridge", "acp", "keep.bin"), "aborted");
        return { agentDir, geminiHome };
      },
      verify: async (_root, { agentDir }) => {
        assert.equal(await fs.readFile(path.join(agentDir, "pi-agy-bridge", "acp", "keep.bin"), "utf8"), "aborted");
        await cleanupLegacyManagedAcpCache(path.join(agentDir, "missing"));
      },
    },
  ];

  for (const row of cases) {
    await t.test(row.name, async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-legacy-cleanup-"));
      try {
        const ctx = await row.setup(root);
        const controller = new AbortController();
        if (row.aborted) controller.abort();
        await cleanupLegacyManagedAcpCache(ctx.agentDir, controller.signal);
        await row.verify(root, ctx);
      } finally {
        // Restore write permissions on any remaining dirs before rm
        await fs.chmod(path.join(root, "agent", "pi-agy-bridge", "acp"), 0o700).catch(() => {});
        await fs.rm(root, { recursive: true, force: true });
      }
    });
  }
});
