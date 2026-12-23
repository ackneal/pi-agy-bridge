export const PI_MCP_SERVER = "pi-agy-bridge_pi";
export const PI_EAGER_MCP_PREFIX = `mcp_${PI_MCP_SERVER}_`;

export function parseEagerPiMcpToolName(name: unknown): { server: string; tool: string } | undefined {
  if (typeof name !== "string" || !name.startsWith(PI_EAGER_MCP_PREFIX)) return undefined;
  const tool = name.slice(PI_EAGER_MCP_PREFIX.length);
  return tool ? { server: PI_MCP_SERVER, tool } : undefined;
}

export function isRegisteredPiMcpTool(mcp: unknown, allowedToolNames: ReadonlySet<string>): mcp is { server: string; tool: string } {
  return mcp !== null && typeof mcp === "object" && !Array.isArray(mcp) &&
    "server" in mcp && mcp.server === PI_MCP_SERVER &&
    "tool" in mcp && typeof mcp.tool === "string" && allowedToolNames.has(mcp.tool);
}
