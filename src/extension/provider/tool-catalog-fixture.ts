import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { connectBridge, parseBridgeUri, type BridgeSocketClient } from "../../mcp/socket.js";
import type { McpToolResult } from "../bridge/capabilities.ts";

// Local ACP stub for both drivers: all tool calls go through the real Unix broker.
let broker: BridgeSocketClient | undefined;
const configOptions: acp.SessionConfigOption[] = ([ ["mode", "default"], ["model", "fixture-model"] ] as const).map(([id, value]) => ({
  id, name: id, type: "select", currentValue: value, options: [{ value, name: value }],
}));
const connection = acp.agent()
  .onRequest(acp.methods.agent.initialize, () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
  }))
  .onRequest(acp.methods.agent.session.new, async ({ params }) => {
    const descriptor = params.mcpServers.find((server) => "args" in server);
    const endpoint = descriptor?.args.at(-1) ?? process.env.PI_AGY_BRIDGE_MCP_ENDPOINT;
    assert.ok(endpoint);
    broker = await connectBridge(parseBridgeUri(endpoint));
    return { sessionId: randomUUID(), configOptions };
  })
  .onRequest(acp.methods.agent.session.setConfigOption, () => ({ configOptions }))
  .onRequest(acp.methods.agent.session.prompt, async ({ params, client }) => {
    const input = params.prompt.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
    assert.ok(broker);
    const names = broker.listTools().map((tool) => tool.name).sort();
    let result: McpToolResult;
    if (input.includes("## Tool result: tool_search")) {
      assert.match(input, /\[User\]: Look up the fixture/);
      assert.match(input, /fixture-search-completed/);
      assert.deepEqual(names, ["fixture_lookup", "tool_search"]);
      const denied = await broker.callTool("fixture_revoked") as McpToolResult;
      assert.equal(denied.isError, true);
      result = await broker.callTool("fixture_lookup") as McpToolResult;
    } else {
      assert.deepEqual(names, ["fixture_revoked", "tool_search"]);
      result = await broker.callTool("tool_search", { query: "fixture_lookup" }) as McpToolResult;
    }
    assert.equal(result.isError, false);
    const text = result.content.map((part) => part.type === "text" ? part.text : "").join("\n");
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    });
    return { stopReason: "end_turn" };
  })
  .onNotification(acp.methods.agent.session.cancel, () => {})
  .connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
await connection.closed;
broker?.close();
