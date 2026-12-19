import assert from "node:assert/strict";
import test from "node:test";
import { isRegisteredPiMcpTool, parseEagerPiMcpToolName } from "./mcp-identity.ts";

for (const row of [
  { name: "registered read", identity: { server: "pi-agy-bridge_pi", tool: "read" }, expected: true },
  { name: "registered bash", identity: { server: "pi-agy-bridge_pi", tool: "bash" }, expected: true },
  { name: "foreign server", identity: { server: "other", tool: "read" }, expected: false },
  { name: "unknown tool", identity: { server: "pi-agy-bridge_pi", tool: "write" }, expected: false },
  { name: "missing server", identity: { tool: "read" }, expected: false },
  { name: "missing tool", identity: { server: "pi-agy-bridge_pi" }, expected: false },
  { name: "non-string tool", identity: { server: "pi-agy-bridge_pi", tool: 42 }, expected: false },
  { name: "null", identity: null, expected: false },
  { name: "undefined", identity: undefined, expected: false },
  { name: "array", identity: [], expected: false },
  { name: "string", identity: "read", expected: false },
]) {
  test(`Pi MCP identity: ${row.name}`, () => {
    const allowed = new Set(["read", "bash"]);

    const registered = isRegisteredPiMcpTool(row.identity, allowed);

    assert.equal(registered, row.expected);
  });
}

for (const row of [
  { name: "eager read", input: "mcp_pi-agy-bridge_pi_read", expected: { server: "pi-agy-bridge_pi", tool: "read" } },
  { name: "eager underscored tool", input: "mcp_pi-agy-bridge_pi_team_board_post", expected: { server: "pi-agy-bridge_pi", tool: "team_board_post" } },
  { name: "bare prefix rejected", input: "mcp_pi-agy-bridge_pi_", expected: undefined },
  { name: "foreign server rejected", input: "mcp_other_read", expected: undefined },
  { name: "native read_file rejected", input: "read_file", expected: undefined },
  { name: "non-string rejected", input: 42, expected: undefined },
]) {
  test(`parseEagerPiMcpToolName: ${row.name}`, () => {
    assert.deepEqual(parseEagerPiMcpToolName(row.input), row.expected);
  });
}
