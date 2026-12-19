import { registerAuthHomeFixture, useAuthHomeFixture } from "./auth-home-fixture.ts";
import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Credential, Provider } from "@earendil-works/pi-ai";
import { Driver as CliDriver } from "../drivers/cli/driver.ts";
import { createAgyBridgeCredential } from "./auth.ts";
import { parseModelsOutput } from "../discovery/models.ts";
import { Bridge } from "./provider.ts";
import { mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";

useAuthHomeFixture();

for (const scenario of [
  { name: "saved CLI", credential: createAgyBridgeCredential("cli") },
  { name: "saved legacy ACP", credential: { ...createAgyBridgeCredential("cli"), driver: "acp" } },
  { name: "OAuth without driver", credential: { type: "oauth" as const, access: "", refresh: "", expires: Date.now() + 60_000 } },
  { name: "legacy api_key marker", credential: { type: "api_key" as const, env: { AGY_BRIDGE_ENABLED: "1" } } },
  { name: "absent auth" },
  { name: "unsupported driver", credential: { ...createAgyBridgeCredential("cli"), driver: "unsupported" } },
  { name: "injected driver", credential: createAgyBridgeCredential("cli"), injected: true },
] satisfies { name: string; credential?: Credential; injected?: boolean }[]) {
  test(`startup single-driver initialization: ${scenario.name}`, async (t) => {
    const directory = await registerAuthHomeFixture(t);
    if (scenario.credential) await writeFile(path.join(directory, "auth.json"), JSON.stringify({ agy: scenario.credential }));
    const commands = new Set<string>();
    const registrations = t.mock.fn((provider: Provider) => {
      assert.equal(bridge.driver.id, "cli");
      assert.ok(provider.getModels().some((model) => model.id === "gemini-3.8-flash"));
    });
    const cliDiscovery = t.mock.method(CliDriver.prototype, "discoverModels", async () => []);
    const injected = scenario.injected ? new CliDriver() : undefined;
    const bridge = new Bridge({
      on() {},
      registerCommand(name: string) { commands.add(name); },
      registerProvider: registrations,
    } as unknown as ExtensionAPI, injected);
    t.after(() => bridge.liveSessions.disposeAll());

    assert.equal(bridge.driver.id, "cli");
    if (injected) assert.equal(bridge.driver, injected);
    assert.equal(registrations.mock.callCount(), 0);
    bridge.start();

    assert.equal(registrations.mock.callCount(), 1);
    assert.equal(cliDiscovery.mock.callCount(), 0);
    assert.equal(commands.has("agy-bridge:doctor"), true);
    assert.equal(commands.has("agy-bridge:driver"), false);
  });
}

test("startup schedules non-blocking legacy <agentDir>/pi-agy-bridge/acp cleanup", async (t) => {
  const agentDir = await registerAuthHomeFixture(t);
  const legacyDir = path.join(agentDir, "pi-agy-bridge", "acp", "cli_mac_arm64-1.5.29");
  await mkdir(legacyDir, { recursive: true });
  await writeFile(path.join(legacyDir, "antigravity"), "legacy-binary");

  let onStart!: (event: { reason: string }, ctx: ExtensionContext) => void;
  let onShutdown!: () => Promise<void>;
  const driver = new CliDriver();
  t.mock.method(driver, "discoverModels", async () => []);
  const bridge = new Bridge({
    on(event: string, handler: any) {
      if (event === "session_start") onStart = handler;
      if (event === "session_shutdown") onShutdown = handler;
    },
    registerCommand() {},
    registerProvider() {},
    sendMessage() {},
  } as unknown as ExtensionAPI, driver);
  bridge.start();
  t.after(async () => { await onShutdown?.(); });

  onStart({ reason: "reload" }, {
    hasUI: false,
    sessionManager: { getSessionId: () => "cleanup-session" },
    modelRegistry: { refresh: async () => {} },
  } as unknown as ExtensionContext);

  for (let i = 0; i < 40; i++) {
    const exists = await stat(path.join(agentDir, "pi-agy-bridge")).then(() => true, () => false);
    if (!exists) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  await assert.rejects(stat(path.join(agentDir, "pi-agy-bridge")));
});

for (const outcome of ["success", "failure"] as const) {
  test(`model refresh remains available after ${outcome} login`, async (t) => {
    let provider!: Provider;
    const pi = {
      on: () => {}, registerCommand: () => {},
      registerProvider: (registered: Provider) => { provider = registered; },
    } as unknown as ExtensionAPI;
    const bridge = new Bridge(pi, new CliDriver());
    t.after(() => bridge.liveSessions.disposeAll());
    bridge.start();
    t.mock.method(bridge.driver.authentication, "login", async () => {
      if (outcome === "failure") throw new Error("synthetic login failure");
    });
    const discovery = t.mock.method(bridge.driver, "discoverModels", async () => parseModelsOutput("gemini-3.8-flash-high  Gemini 3.8 Flash (High)"));
    const login = Promise.resolve(provider.auth!.oauth!.login({
      signal: new AbortController().signal, notify: () => {}, prompt: async () => "",
    }));
    if (outcome === "failure") await assert.rejects(login, /synthetic login failure/);
    else await login;

    await provider.refreshModels!({
      allowNetwork: true, signal: new AbortController().signal,
      publish: async (publication) => { publication.update?.(); return true; },
    });

    assert.equal(discovery.mock.callCount(), 1);
    assert.equal(provider.getModels()[0]?.id, "gemini-3.8-flash");
  });
}
