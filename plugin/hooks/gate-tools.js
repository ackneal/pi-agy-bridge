#!/usr/bin/env node
import path from "node:path";
import { decide as verifyArtifactPath } from "./restrict-read-file.js";

const malformed = { decision: "deny", reason: "Malformed Request: Invalid or missing arguments" };
const MCP_TOOL_PREFIX = "mcp_pi-agy-bridge_pi_";

export async function decide(input) {
  const toolCall = input?.toolCall;
  const name = toolCall?.name;
  if (typeof name !== "string" || !name) {
    return malformed;
  }

  if (name.startsWith(MCP_TOOL_PREFIX) && name.length > MCP_TOOL_PREFIX.length) {
    return { decision: "allow" };
  }

  if (name === "read_file") {
    return await verifyArtifactPath(input);
  }

  return {
    decision: "deny",
    reason: `Tool '${name}' is unauthorized. In Pi bridge mode, only 'pi-agy-bridge_pi' MCP tools and 'read_file' (for step artifacts) are allowed.`,
  };
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  try {
    let input = "";
    for await (const chunk of process.stdin) {
      input += chunk;
    }
    console.log(JSON.stringify(await decide(JSON.parse(input))));
  } catch {
    console.log(JSON.stringify(malformed));
  }
}
