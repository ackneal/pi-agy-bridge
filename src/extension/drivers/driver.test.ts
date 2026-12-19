import assert from "node:assert/strict";
import cp from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { describe, test } from "node:test";
import type { DriverId } from "./types.ts";
import { Driver as CliDriver } from "./cli/driver.ts";
import { prepareRuntime as prepareCliRuntime, resolveModelAndEffort } from "./cli/session.ts";
import { createBridgeDriver } from "./driver.ts";
import { parseModelsOutput } from "../discovery/models.ts";
import { LiveSession } from "../session/session.ts";

describe("createBridgeDriver", () => {
  for (const scenario of [
    { name: "default", id: undefined, expected: "cli" },
    { name: "CLI", id: "cli", expected: "cli" },
  ] satisfies { name: string; id: DriverId | undefined; expected: DriverId }[]) {
    test(`driver selection does not detect or probe executables: ${scenario.name}`, (t) => {
      const unexpected = () => { throw new Error("Selection must not inspect executables or authentication"); };
      const inspections = [
        t.mock.method(fs, "existsSync", unexpected),
        t.mock.method(fs, "statSync", unexpected),
        t.mock.method(fs, "accessSync", unexpected),
        t.mock.method(cp, "spawn", unexpected),
        t.mock.method(cp, "execFile", unexpected),
      ];
      syncBuiltinESMExports();
      t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

      const driver = createBridgeDriver(scenario.id);

      assert.equal(driver.id, scenario.expected);
      assert.equal(driver.sessionVersion, "cli:v1");
      assert.ok(driver instanceof CliDriver);
      for (const inspection of inspections) assert.equal(inspection.mock.callCount(), 0);
      assert.ok(driver.initialModels.some((model) => model.id === "gemini-3.8-flash"));
    });
  }

  test("unsupported driver is rejected instead of selecting a backend", () => {
    const id = "acp" as unknown as DriverId;

    assert.throws(() => createBridgeDriver(id), /Unsupported Antigravity driver: acp/);
  });
});

describe("session version propagation", () => {
  test("preparation passes the supplied session version unchanged", async (t) => {
    const session = new LiveSession("pi-version-routing");
    t.after(() => session.dispose());
    const preparationId = session.beginPreparation();
    const model = parseModelsOutput("gemini-3.8-flash-high  Gemini 3.8 Flash (High)")[0]!;
    const version = "opaque-custom-format:v7";
    const stopAfterRead = new Error("stop after verifying state lookup");
    const reads: unknown[][] = [];
    const dependencies = {
      sessionVersion: version,
      store: {
        get: async (...args: [string, string]) => {
          reads.push(args);
          throw stopAfterRead;
        },
        delete: async () => { throw new Error("Preparation must stop at lookup"); },
      },
      sync: {
        decide: () => { throw new Error("Preparation must stop at lookup"); },
      },
      installPlugin: async () => { throw new Error("Preparation must stop at lookup"); },
    };
    const options = { env: { AGY_BRIDGE_ENABLED: "1" } };

    await assert.rejects(
      prepareCliRuntime(model, { messages: [] }, [], [], options, process.cwd(), dependencies, session, resolveModelAndEffort(model.id), preparationId),
      stopAfterRead,
    );

    assert.deepEqual(reads, [[session.piSessionId, version]]);
  });
});
