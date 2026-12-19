import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AGY_APP_DATA_DIR, prepareDriverCwd } from "./cwd.ts";

for (const source of ["default", "environment", "expanded home", "empty environment"] as const) {
  for (const customAppDir of [undefined, "pi-agy-bridge-live-test"] as const) {
    test(`working directory (${source}, appDataDir=${customAppDir ?? "default"})`, (t) => {
      const home = mkdtempSync(path.join(os.tmpdir(), "agy-driver-cwd-"));
      const previous = process.env.GEMINI_HOME;
      t.after(() => {
        if (previous === undefined) delete process.env.GEMINI_HOME;
        else process.env.GEMINI_HOME = previous;
        rmSync(home, { recursive: true, force: true });
      });
      t.mock.method(os, "homedir", () => home);
      const configured = source === "environment" ? path.join(home, "custom") : source === "expanded home" ? "~/custom" : "";
      if (source === "default") delete process.env.GEMINI_HOME;
      else process.env.GEMINI_HOME = configured;
      const base = source === "environment" || source === "expanded home" ? path.join(home, "custom") : path.join(home, ".gemini");

      const cwd = prepareDriverCwd(customAppDir);

      assert.equal(cwd, path.join(base, customAppDir ?? AGY_APP_DATA_DIR));
      assert.equal(statSync(cwd).isDirectory(), true);
      assert.equal(prepareDriverCwd(customAppDir), cwd);
    });
  }
}
