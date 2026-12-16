import { test } from "node:test";
import * as acp from "@agentclientprotocol/sdk";
import { Connection } from "./connection.ts";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { discoverModels, newDiscoverySession, withDiscovery } from "./discovery.ts";
import { resolveEffort } from "./options.ts";

for (const mode of ["catalog", "missing", "empty", "required", "browser", "fragmented-browser", "failure", "hang", "cancel"]) {
  test(`ACP discovery ${mode}`, async () => {
    const options = { executable: process.execPath, cwd: process.cwd(), args: ["--experimental-strip-types", fileURLToPath(new URL("./discovery-fixture.ts", import.meta.url)), mode === "cancel" ? "hang" : mode], requestTimeoutMs: 2500 };
    const start = Date.now();
    const listeners = process.listenerCount("exit");
    if (mode === "catalog") {
      const models = await discoverModels(options);
      const model = models?.[0];
      assert.equal(model?.id, "novel");
      assert.equal(model.thinkingLevelMap?.low, null);
      assert.equal(resolveEffort(model, undefined), undefined);
      assert.throws(() => resolveEffort(model, { reasoning: "low" }), /Unsupported ACP thinking_level for novel: low/);
      for (const reasoning of ["high", "xhigh", "max"] as const) {
        assert.equal(model.thinkingLevelMap?.[reasoning], reasoning);
        assert.equal(resolveEffort(model, { reasoning }), reasoning);
      }
    } else if (["required", "browser", "fragmented-browser"].includes(mode)) {
      assert.equal(await discoverModels(options), undefined, "login must not replace the cached catalog");
    } else {
      await assert.rejects(discoverModels(options, mode === "cancel" ? AbortSignal.timeout(600) : undefined),
        mode === "missing" ? /configuration/ : mode === "empty" ? /empty/ : mode === "failure" ? /synthetic failure/ : /timeout|disposed|aborted/i);
    }
    assert.equal(process.listenerCount("exit"), listeners);
    assert.ok(Date.now() - start < 5000, "bounded cleanup");
  });
}

for (const grouped of [false, true]) {
  test(`ACP discovery preserves server-advertised Claude models (${grouped ? "grouped" : "flat"})`, async (t) => {
    const values = [
      { value: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
      { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
    ];
    t.mock.method(Connection.prototype, "start", async () => ({ protocolVersion: acp.PROTOCOL_VERSION }));
    t.mock.method(Connection.prototype, "dispose", async () => {});
    t.mock.method(Connection.prototype, "request", async () => ({
      sessionId: "synthetic", configOptions: [{ id: "model", name: "Model", type: "select", currentValue: values[0]!.value,
        options: grouped ? [{ group: "available", name: "Available models", options: values }] : values }],
    }));
    const models = await discoverModels({ executable: "unused", cwd: process.cwd() });
    assert.deepEqual(models?.map(({ id, name }) => ({ id, name })), values.map(({ value, name }) => ({ id: value, name })));
  });
}

for (const scenario of [
  { name: "SDK auth-required", error: acp.RequestError.authRequired(), fallback: true },
  { name: "message alone", error: new acp.RequestError(-32603, "Authentication required"), fallback: false },
  { name: "generic error", error: new Error("Authentication required"), fallback: false },
  { name: "disconnection", error: new Error("ACP transport closed"), fallback: false },
  { name: "initialization auth-required", error: acp.RequestError.authRequired(), fallback: true, initialize: true },
  { name: "cancelled auth-required", error: acp.RequestError.authRequired(), fallback: false, cancel: true },
]) {
  test(`ACP discovery classification: ${scenario.name}`, async (t) => {
    const controller = new AbortController();
    t.mock.method(Connection.prototype, "start", async () => {
      if (scenario.initialize) throw scenario.error;
      return { protocolVersion: acp.PROTOCOL_VERSION };
    });
    t.mock.method(Connection.prototype, "dispose", async () => {});
    const request = t.mock.method(Connection.prototype, "request", async (method: acp.AgentRequestMethod, params: acp.AgentRequestParamsByMethod[acp.AgentRequestMethod]) => {
      assert.equal(method, acp.methods.agent.session.new);
      assert.deepEqual(params, { cwd: process.cwd(), mcpServers: [], _meta: { antigravity: { enabledTools: [] } } });
      if (scenario.cancel) controller.abort(new Error("cancelled"));
      throw scenario.error;
    });
    const result = discoverModels({ executable: "unused", cwd: process.cwd() }, controller.signal);
    if (scenario.fallback) assert.equal(await result, undefined);
    else await assert.rejects(result, (error) => error === (scenario.cancel ? controller.signal.reason : scenario.error));
    assert.equal(request.mock.callCount(), scenario.initialize ? 0 : 1);
  });
}

test("ACP explicit session verification still creates a session", async (t) => {
  t.mock.method(Connection.prototype, "start", async () => ({ protocolVersion: acp.PROTOCOL_VERSION }));
  t.mock.method(Connection.prototype, "dispose", async () => {});
  const request = t.mock.method(Connection.prototype, "request", async () => ({ sessionId: "verified" } as never));
  const session = await withDiscovery({ executable: "unused", cwd: process.cwd() }, undefined,
    (connection) => newDiscoverySession(connection, process.cwd()));
  assert.equal(session.sessionId, "verified");
  assert.equal(request.mock.callCount(), 1);
});
