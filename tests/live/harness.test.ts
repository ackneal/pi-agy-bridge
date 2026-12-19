import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import * as acp from "@agentclientprotocol/sdk";
import { AuthenticationRequiredError, CompatibilityError } from "../../src/extension/shared/types.ts";
import {
  LIVE_OPT_IN_SKIP_MESSAGE,
  LiveInconclusiveError,
  LiveSkipError,
  assertSafeIsolatedAppDataDir,
  classifyLiveOutcome,
  computeExitCode,
  createIsolatedAppDataDir,
  createSolidPng,
  createSolidPngBase64,
  formatLiveSummaryTable,
  isLiveTestOptedIn,
  redactSensitiveText,
  removeIsolatedAppDataDir,
  removeTempWorkspace,
  type LiveCheckStatus,
} from "./harness.ts";

const liveRunnerPath = fileURLToPath(new URL("./agy-live.ts", import.meta.url));

describe("opt-in guard", () => {
  const cases: {
    name: string;
    env: NodeJS.ProcessEnv;
    expected: boolean;
  }[] = [
    { name: "unset AGY_LIVE_TEST", env: {}, expected: false },
    { name: "empty AGY_LIVE_TEST", env: { AGY_LIVE_TEST: "" }, expected: false },
    { name: "AGY_LIVE_TEST=0", env: { AGY_LIVE_TEST: "0" }, expected: false },
    { name: "AGY_LIVE_TEST=true", env: { AGY_LIVE_TEST: "true" }, expected: false },
    { name: "AGY_LIVE_TEST=1", env: { AGY_LIVE_TEST: "1" }, expected: true },
  ];

  for (const row of cases) {
    test(row.name, () => {
      assert.equal(isLiveTestOptedIn(row.env), row.expected);
    });
  }

  test("agy-live.ts prints SKIP message and exits 0 immediately when AGY_LIVE_TEST !== 1", () => {
    const cleanEnv = { ...process.env };
    delete cleanEnv.AGY_LIVE_TEST;

    const result = spawnSync(
      process.execPath,
      ["--experimental-transform-types", liveRunnerPath],
      {
        env: cleanEnv,
        encoding: "utf8",
        timeout: 10_000,
      },
    );

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), LIVE_OPT_IN_SKIP_MESSAGE);
  });
});

describe("classifyLiveOutcome", () => {
  const cases: {
    name: string;
    error: unknown;
    expectedStatus: Exclude<LiveCheckStatus, "PASS">;
  }[] = [
    {
      name: "LiveSkipError instance",
      error: new LiveSkipError("agy binary missing"),
      expectedStatus: "SKIP",
    },
    {
      name: "CompatibilityError BINARY_NOT_FOUND",
      error: new CompatibilityError('Antigravity CLI executable "agy" was not found in PATH.', {
        code: "BINARY_NOT_FOUND",
      }),
      expectedStatus: "SKIP",
    },
    {
      name: "spawn agy ENOENT",
      error: Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" }),
      expectedStatus: "SKIP",
    },
    {
      name: "AuthenticationRequiredError instance",
      error: new AuthenticationRequiredError(),
      expectedStatus: "SKIP",
    },
    {
      name: "ACP -32000 auth required RequestError",
      error: new acp.RequestError(-32000, "Authentication required. Run /login to authenticate."),
      expectedStatus: "SKIP",
    },
    {
      name: "nested auth required message",
      error: new Error("Failed to start session", {
        cause: new Error("Open the following link to authenticate the ACP server: https://accounts.google.com/o/oauth2/auth?code=secret"),
      }),
      expectedStatus: "SKIP",
    },
    {
      name: "sandbox Unix socket listen EPERM",
      error: Object.assign(new Error("listen EPERM: operation not permitted /tmp/pab-501/1234-abcd.sock"), {
        code: "EPERM",
      }),
      expectedStatus: "SKIP",
    },
    {
      name: "sandbox TCP localhost bind EPERM from agy models",
      error: new Error('Failed to discover Antigravity CLI models via "agy models"', {
        cause: Object.assign(new Error("Command failed: agy models"), {
          stderr: "CLI failed to start - listen tcp 127.0.0.1:0: bind: operation not permitted",
        }),
      }),
      expectedStatus: "SKIP",
    },
    {
      name: "sandbox ~/.gemini write EACCES",
      error: Object.assign(
        new Error("EACCES: permission denied, mkdir '/Users/test/.gemini/pi-agy-bridge-live-abc123'"),
        { code: "EACCES" },
      ),
      expectedStatus: "SKIP",
    },
    {
      name: "LiveInconclusiveError instance",
      error: new LiveInconclusiveError("upstream 503"),
      expectedStatus: "INCONCLUSIVE",
    },
    {
      name: "HTTP 429 rate limit",
      error: new Error("ACP request failed: HTTP 429 Too Many Requests"),
      expectedStatus: "INCONCLUSIVE",
    },
    {
      name: "quota exceeded / RESOURCE_EXHAUSTED",
      error: new acp.RequestError(-32603, "Internal error", {
        details: "RESOURCE_EXHAUSTED: Monthly usage limit reached (GoUsageLimitError)",
      }),
      expectedStatus: "INCONCLUSIVE",
    },
    {
      name: "503 model overloaded",
      error: new Error("503 Service Unavailable: model is overloaded, try again later"),
      expectedStatus: "INCONCLUSIVE",
    },
    {
      name: "ACP contract mismatch fails hard",
      error: new assert.AssertionError({
        message: 'Expected configOptions to include "model"',
        actual: ["mode"],
        expected: ["model"],
      }),
      expectedStatus: "FAIL",
    },
    {
      name: "secret canary leak fails hard",
      error: new Error("Canary from workspace secret.txt must never leak via native read_file"),
      expectedStatus: "FAIL",
    },
    {
      name: "arbitrary workspace ENOENT fails hard (not missing agy)",
      error: Object.assign(new Error("ENOENT: no such file or directory, open '/tmp/ws/missing.txt'"), {
        code: "ENOENT",
      }),
      expectedStatus: "FAIL",
    },
  ];

  for (const row of cases) {
    test(row.name, () => {
      const outcome = classifyLiveOutcome(row.error, { homeDir: "/Users/test" });
      assert.equal(outcome.status, row.expectedStatus);
      assert.ok(!outcome.reason.includes("/Users/test"), `Expected home dir redaction in: ${outcome.reason}`);
    });
  }
});

describe("redactSensitiveText", () => {
  const homeDir = "/Users/alice";
  const cases: {
    name: string;
    input: string;
    mustNotContain: string[];
    mustContain: string[];
  }[] = [
    {
      name: "redacts Google ya29.* access tokens",
      input: "token=ya29.a0AfB_byC1234567890-xyz_SECRET leaked",
      mustNotContain: ["a0AfB_byC1234567890-xyz_SECRET"],
      mustContain: ["ya29.[REDACTED]"],
    },
    {
      name: "redacts Google AIza* API keys",
      input: "key AIzaSyD-9876543210abcdefGHIJKLMN used",
      mustNotContain: ["SyD-9876543210abcdefGHIJKLMN"],
      mustContain: ["AIza[REDACTED]"],
    },
    {
      name: "redacts Bearer tokens",
      input: "Authorization: Bearer eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig",
      mustNotContain: ["eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9"],
      mustContain: ["Bearer [REDACTED]"],
    },
    {
      name: "redacts OAuth URLs",
      input: "Open https://accounts.google.com/o/oauth2/v2/auth?client_id=123&code=4/0AdQt8qhSECRET&scope=openid now",
      mustNotContain: ["4/0AdQt8qhSECRET", "client_id=123"],
      mustContain: ["[REDACTED_OAUTH_URL]"],
    },
    {
      name: "replaces home directory with ~",
      input: "open /Users/alice/.gemini/pi-agy-bridge-live-1a2b3c/log.txt and /Users/alice/work",
      mustNotContain: ["/Users/alice"],
      mustContain: ["~/.gemini/pi-agy-bridge-live-1a2b3c/log.txt", "~/work"],
    },
  ];

  for (const row of cases) {
    test(row.name, () => {
      const actual = redactSensitiveText(row.input, { homeDir });
      for (const forbidden of row.mustNotContain) {
        assert.ok(!actual.includes(forbidden), `Redacted output leaked ${forbidden}: ${actual}`);
      }
      for (const expected of row.mustContain) {
        assert.ok(actual.includes(expected), `Expected ${expected} in: ${actual}`);
      }
    });
  }
});

describe("pure-JS PNG generator", () => {
  const cases: {
    name: string;
    width: number;
    height: number;
    rgb: readonly [number, number, number];
  }[] = [
    { name: "16x16 solid red", width: 16, height: 16, rgb: [255, 0, 0] },
    { name: "16x16 solid blue", width: 16, height: 16, rgb: [0, 0, 255] },
    { name: "4x2 solid green", width: 4, height: 2, rgb: [0, 255, 0] },
  ];

  for (const row of cases) {
    test(`encodes valid PNG structure and zlib-inflatable RGB scanlines: ${row.name}`, () => {
      const png = createSolidPng(row.width, row.height, row.rgb);
      const b64 = createSolidPngBase64(row.width, row.height, row.rgb);
      assert.deepEqual(Buffer.from(b64, "base64"), png);

      // Verify 8-byte PNG signature
      assert.deepEqual(png.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

      let offset = 8;
      const chunks: { type: string; data: Buffer }[] = [];
      while (offset < png.length) {
        const length = png.readUInt32BE(offset);
        const type = png.subarray(offset + 4, offset + 8).toString("ascii");
        const data = png.subarray(offset + 8, offset + 8 + length);
        chunks.push({ type, data });
        offset += 12 + length;
      }

      assert.equal(offset, png.length);
      assert.deepEqual(
        chunks.map((c) => c.type),
        ["IHDR", "IDAT", "IEND"],
      );

      const ihdr = chunks[0]!.data;
      assert.equal(ihdr.readUInt32BE(0), row.width);
      assert.equal(ihdr.readUInt32BE(4), row.height);
      assert.equal(ihdr[8], 8); // bit depth
      assert.equal(ihdr[9], 2); // truecolor RGB

      const raw = zlib.inflateSync(chunks[1]!.data);
      const stride = 1 + row.width * 3;
      assert.equal(raw.length, stride * row.height);
      for (let y = 0; y < row.height; y++) {
        assert.equal(raw[y * stride], 0); // Filter None
        for (let x = 0; x < row.width; x++) {
          const idx = y * stride + 1 + x * 3;
          assert.deepEqual([raw[idx], raw[idx + 1], raw[idx + 2]], [...row.rgb]);
        }
      }
    });
  }

  for (const invalid of [
    { name: "zero width", width: 0, height: 16, rgb: [255, 0, 0] as const },
    { name: "negative height", width: 16, height: -1, rgb: [255, 0, 0] as const },
    { name: "channel > 255", width: 16, height: 16, rgb: [256, 0, 0] as const },
  ]) {
    test(`rejects invalid input: ${invalid.name}`, () => {
      assert.throws(() => createSolidPng(invalid.width, invalid.height, invalid.rgb));
    });
  }
});

describe("isolated appDataDir and workspace cleanup safety", () => {
  const rejectedAppDataDirs = [
    { name: "antigravity-cli", value: "antigravity-cli" },
    { name: "pi-agy-bridge", value: "pi-agy-bridge" },
    { name: "empty string", value: "" },
    { name: "dot", value: "." },
    { name: "dot-dot", value: ".." },
    { name: "bare prefix without runId", value: "pi-agy-bridge-live-" },
    { name: "absolute path", value: "/Users/alice/.gemini/pi-agy-bridge-live-123" },
    { name: "nested path traversal", value: "pi-agy-bridge-live-123/../pi-agy-bridge" },
    { name: "slash in relative path", value: "pi-agy-bridge-live-123/sub" },
  ];

  for (const row of rejectedAppDataDirs) {
    test(`refuses unsafe appDataDir (${row.name}): ${JSON.stringify(row.value)}`, async () => {
      const fakeGeminiHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-safe-home-"));
      try {
        const protectedCli = path.join(fakeGeminiHome, "antigravity-cli");
        const protectedBridge = path.join(fakeGeminiHome, "pi-agy-bridge");
        await fs.mkdir(protectedCli, { recursive: true });
        await fs.mkdir(protectedBridge, { recursive: true });

        assert.throws(() => assertSafeIsolatedAppDataDir(row.value));
        await assert.rejects(() => removeIsolatedAppDataDir(row.value, fakeGeminiHome));

        // Both real directories must remain untouched
        assert.ok((await fs.stat(protectedCli)).isDirectory());
        assert.ok((await fs.stat(protectedBridge)).isDirectory());
      } finally {
        await fs.rm(fakeGeminiHome, { recursive: true, force: true });
      }
    });
  }

  test("deletes valid isolated pi-agy-bridge-live-<runId> while leaving siblings intact", async () => {
    const fakeGeminiHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-isolated-clean-"));
    try {
      const protectedCli = path.join(fakeGeminiHome, "antigravity-cli");
      const protectedBridge = path.join(fakeGeminiHome, "pi-agy-bridge");
      const appDataDir = createIsolatedAppDataDir("run_abc123");
      const liveDir = path.join(fakeGeminiHome, appDataDir);

      await fs.mkdir(protectedCli, { recursive: true });
      await fs.mkdir(protectedBridge, { recursive: true });
      await fs.mkdir(path.join(liveDir, "brain", "conv-1"), { recursive: true });

      await removeIsolatedAppDataDir(appDataDir, fakeGeminiHome);

      await assert.rejects(fs.access(liveDir), { code: "ENOENT" });
      assert.ok((await fs.stat(protectedCli)).isDirectory());
      assert.ok((await fs.stat(protectedBridge)).isDirectory());
    } finally {
      await fs.rm(fakeGeminiHome, { recursive: true, force: true });
    }
  });

  test("removeTempWorkspace only deletes pi-agy-bridge-live-ws-* inside tmpRoot", async () => {
    const fakeTmp = await fs.mkdtemp(path.join(os.tmpdir(), "agy-ws-root-"));
    try {
      const validWs = await fs.mkdtemp(path.join(fakeTmp, "pi-agy-bridge-live-ws-"));
      const otherDir = path.join(fakeTmp, "important-project");
      await fs.mkdir(otherDir, { recursive: true });

      await assert.rejects(() => removeTempWorkspace(otherDir, fakeTmp));
      assert.ok((await fs.stat(otherDir)).isDirectory());

      await removeTempWorkspace(validWs, fakeTmp);
      await assert.rejects(fs.access(validWs), { code: "ENOENT" });
    } finally {
      await fs.rm(fakeTmp, { recursive: true, force: true });
    }
  });
});

describe("summary table and exit code policy", () => {
  const exitCases: {
    name: string;
    statuses: LiveCheckStatus[];
    expectedCode: 0 | 1;
  }[] = [
    { name: "all PASS exits 0", statuses: ["PASS", "PASS"], expectedCode: 0 },
    { name: "all SKIP exits 0", statuses: ["SKIP", "SKIP"], expectedCode: 0 },
    { name: "PASS + INCONCLUSIVE + SKIP exits 0", statuses: ["PASS", "INCONCLUSIVE", "SKIP"], expectedCode: 0 },
    { name: "any FAIL exits 1", statuses: ["PASS", "SKIP", "INCONCLUSIVE", "FAIL"], expectedCode: 1 },
  ];

  for (const row of exitCases) {
    test(row.name, () => {
      assert.equal(
        computeExitCode(row.statuses.map((status) => ({ status }))),
        row.expectedCode,
      );
    });
  }

  test("formats summary table with version, model, totals, and redaction", () => {
    const output = formatLiveSummaryTable(
      {
        agyVersion: "1.6.1",
        model: "gemini-3.8-flash",
        durationMs: 1250,
        results: [
          { id: "1", name: "Discovery", status: "PASS", durationMs: 400, detail: "token ya29.secret_abc in /Users/bob" },
          { id: "2", name: "Boundary", status: "SKIP", durationMs: 850, detail: "listen EPERM" },
        ],
      },
      { homeDir: "/Users/bob" },
    );

    assert.match(output, /1\.6\.1/);
    assert.match(output, /gemini-3\.8-flash/);
    assert.match(output, /PASS=1 FAIL=0 INCONCLUSIVE=0 SKIP=1/);
    assert.ok(!output.includes("secret_abc"));
    assert.ok(!output.includes("/Users/bob"));
    assert.match(output, /ya29\.\[REDACTED\]/);
  });
});
