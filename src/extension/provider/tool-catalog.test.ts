import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { Context, Model, Tool } from "@earendil-works/pi-ai";
import { SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Driver as AcpDriver } from "../drivers/acp/driver.ts";
import { Driver as CliDriver } from "../drivers/cli/driver.ts";
import { Bridge, streamProvider } from "./provider.ts";

const model: Model<"agy"> = {
  id: "fixture-model", name: "Fixture", api: "agy", provider: "agy", baseUrl: "agy", reasoning: false,
  input: ["text"], contextWindow: 8192, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const search: Tool = { name: "tool_search", description: "Find deferred tools", parameters: { type: "object" } };
const lookup: Tool = { name: "fixture_lookup", description: "Read the fixture", parameters: { type: "object" } };
const revoked: Tool = { name: "fixture_revoked", description: "Previously available fixture tool", parameters: { type: "object" } };

async function createFixture(t: TestContext, backend: "cli" | "acp") {
  const directory = await mkdtemp(join(tmpdir(), "agy-tool-catalog-"));
  const home = process.env.GEMINI_HOME;
  const override = process.env.AGY_ACP_DIR;
  process.env.GEMINI_HOME = directory;
  delete process.env.AGY_ACP_DIR;
  const fixture = fileURLToPath(new URL("./tool-catalog-fixture.ts", import.meta.url));
  const driver = backend === "cli" ? new CliDriver() : new AcpDriver(async () => ({
    executable: process.execPath, args: ["--experimental-strip-types", fixture],
  }));
  const bridge = new Bridge({} as ExtensionAPI, driver);
  t.after(async () => {
    try { await bridge.liveSessions.disposeAll(); }
    finally {
      if (home === undefined) delete process.env.GEMINI_HOME;
      else process.env.GEMINI_HOME = home;
      if (override === undefined) delete process.env.AGY_ACP_DIR;
      else process.env.AGY_ACP_DIR = override;
      await rm(directory, { recursive: true, force: true });
    }
  });
  if (driver instanceof CliDriver) {
    const executable = join(directory, "fake-agy");
    await writeFile(executable, `#!/bin/sh
case "$1" in
  --version) echo 1.2.14 ;;
  acp) exec ${JSON.stringify(process.execPath)} --experimental-strip-types ${JSON.stringify(fixture)} ;;
  *) exit 99 ;;
esac
`, { mode: 0o700 });
    t.mock.method(driver, "detectExecutable", () => executable);
    t.mock.method(driver, "installPlugin", async () => {});
  }
  const sessionId = bridge.piContextAdapter.bind(SessionManager.inMemory(directory));
  return { bridge, sessionId, live: bridge.liveSessions.getOrCreate(sessionId) };
}

for (const backend of ["cli", "acp"] as const) {
  for (const changed of [false, true]) {
    test(`${backend}: parked tool_search ${changed ? "rebuilds for a changed" : "continues with the same"} MCP catalog`, { timeout: 10_000 }, async (t) => {
      const { bridge, sessionId, live } = await createFixture(t, backend);
      const initial: Context = { messages: [
        { role: "system", content: "Fixture instructions", toolsAdded: [search, revoked], timestamp: 1 },
        { role: "user", content: "Look up the fixture", timestamp: 2 },
      ] };
      const send = (context: Context) => streamProvider(model, context, { sessionId }, bridge).result();
      const first = await send(initial);
      assert.equal(first.stopReason, "toolUse", first.errorMessage ?? "search handoff");
      const searchCall = first.content.find((part) => part.type === "toolCall");
      assert.equal(searchCall?.name, search.name);
      const proc = live.activeProcess;
      const broker = live.activeMcpServer;
      assert.ok(proc && broker?.hasPendingCalls);
      const cleanup: string[] = [];
      const abort = proc.abort.bind(proc);
      const close = broker.close.bind(broker);
      t.mock.method(proc, "abort", async () => {
        assert.equal(live.activeProcess, null);
        assert.equal(live.activeMcpServer, null);
        cleanup.push("abort");
        await abort();
      });
      t.mock.method(broker, "close", async () => {
        cleanup.push("close");
        await close();
      });

      const next: Context = { messages: [...initial.messages, first, {
        role: "toolResult", toolCallId: searchCall!.id, toolName: search.name, isError: false,
        content: [{ type: "text", text: "fixture-search-completed" }], timestamp: 3,
      }] };
      if (changed) next.messages.push({
        role: "system", content: "", toolsAdded: [lookup], toolsRemoved: [{ name: revoked.name }], timestamp: 4,
      });
      const second = await send(next);
      if (!changed) {
        assert.equal(second.stopReason, "stop", second.errorMessage ?? "completion of parked prompt");
        assert.deepEqual(second.content, [{ type: "text", text: "fixture-search-completed" }]);
        assert.equal(live.activeProcess, proc);
        assert.equal(live.activeMcpServer, broker);
        assert.deepEqual(cleanup, []);
        return;
      }

      assert.equal(second.stopReason, "toolUse", second.errorMessage ?? "lookup handoff");
      const lookupCall = second.content.find((part) => part.type === "toolCall");
      assert.equal(lookupCall?.name, lookup.name, "use newly active tool without rerunning the completed search");
      assert.notEqual(live.activeProcess, proc);
      assert.notEqual(live.activeMcpServer, broker);
      assert.notEqual(second.responseId, first.responseId);
      assert.deepEqual(cleanup, ["abort", "close"]);
      const replacement = live.activeProcess;
      const third = await send({ messages: [...next.messages, second, {
        role: "toolResult", toolCallId: lookupCall!.id, toolName: lookup.name, isError: false,
        content: [{ type: "text", text: "fixture value" }], timestamp: 5,
      }] });
      assert.equal(third.stopReason, "stop", third.errorMessage ?? "completion of rebuilt prompt");
      assert.deepEqual(third.content, [{ type: "text", text: "fixture value" }]);
      assert.equal(live.activeProcess, replacement);
    });
  }
}
