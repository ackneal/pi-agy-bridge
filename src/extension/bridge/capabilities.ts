import { createHash, randomUUID } from "node:crypto";
import type { JsonObject, Message, Tool, ToolCall } from "@earendil-works/pi-ai";
import type { TSchema } from "typebox";
import type { SessionResources } from "../session/session.ts";
import { debugArtifact, debugLog, isDebugEnabled } from "../shared/debug.ts";

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties?: Record<string, unknown>;
    required?: string[];
    [key: string]: unknown;
  };
}

export const AGY_MCP_PREFIX = "mcp__pi__";

export function fromMcpToolName(mcpName: string): string {
  return mcpName.startsWith(AGY_MCP_PREFIX)
    ? mcpName.slice(AGY_MCP_PREFIX.length)
    : mcpName;
}

export function translateToolSchema(
  parameters?: TSchema | Record<string, unknown>
): McpToolDefinition["inputSchema"] {
  if (!parameters || typeof parameters !== "object") {
    return { type: "object", properties: {} };
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(JSON.stringify(parameters)) as Record<string, unknown>;
  } catch {
    parsed = {};
  }

  if (parsed["type"] !== "object") {
    return { type: "object", properties: {} };
  }

  return {
    ...parsed,
    type: "object",
    properties: isRecord(parsed["properties"]) ? parsed["properties"] : {},
  };
}

export function piToolToMcpTool(tool: Tool): McpToolDefinition {
  return {
    name: tool.name,
    description: tool.description ?? "",
    inputSchema: translateToolSchema(tool.parameters),
  };
}

export function isAllowedPiToolName(toolName: string, allowedToolNames: ReadonlySet<string>): boolean {
  return toolName.startsWith(AGY_MCP_PREFIX) && allowedToolNames.has(toolName);
}

export interface McpToolResult {
  content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
  isError?: boolean;
}

function createToolCatalog(tools: readonly Tool[]): Map<string, McpToolDefinition> {
  return new Map(tools.map((tool) => [tool.name, piToolToMcpTool(tool)]));
}

function serializeToolCatalog(catalog: Map<string, McpToolDefinition>): string {
  // Tool order and JSON object member order do not change the declarations.
  const tools = [...catalog.keys()].sort().map((name) => catalog.get(name));
  return JSON.stringify(tools, (_key, value: unknown) => isRecord(value)
    ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
    : value);
}

export class PiToolAdapter {
  private readonly tools: Map<string, McpToolDefinition>;
  private readonly catalog: string;
  private readonly resources: SessionResources | undefined;

  constructor(tools: readonly Tool[], resources?: SessionResources) {
    this.tools = createToolCatalog(tools);
    this.catalog = serializeToolCatalog(this.tools);
    this.resources = resources;
  }

  public list(): McpToolDefinition[] {
    return [...this.tools.values()];
  }

  public matchesToolCatalog(tools: readonly Tool[]): boolean {
    return this.catalog === serializeToolCatalog(createToolCatalog(tools));
  }

  public createCall(name: string, args: JsonObject): ToolCall | undefined {
    if (!this.tools.has(name)) return undefined;
    return {
      type: "toolCall",
      id: `pi_${randomUUID()}`,
      name,
      arguments: name === "pty" ? this.restoreTerminalHandles(args) as JsonObject : args,
    };
  }

  public toMcpResult(
    message: Extract<Message, { role: "toolResult" }>,
    call: ToolCall
  ): McpToolResult {
    const isPtyCall = call.name === "pty";
    const isPtyStart = isPtyCall && hasOperation(call.arguments, "start");
    if (isPtyCall) this.exposeTerminalHandles(message.details, isPtyStart);
    const content = message.content.map((block) => {
      if (block.type === "image") {
        return { type: "image" as const, data: block.data, mimeType: block.mimeType };
      }
      const text = isPtyCall ? this.exposeTextHandles(block.text, isPtyStart) : block.text;
      return { type: "text" as const, text };
    });

    if (isPtyStart && message.details === undefined) {
      for (const block of message.content) {
        if (block.type !== "text") continue;
        const parsed = parseJson(block.text);
        if (parsed !== undefined) this.exposeTerminalHandles(parsed, true);
      }
    }

    return { content, isError: message.isError };
  }

  private restoreTerminalHandles(value: unknown, fieldName = ""): unknown {
    if (typeof value === "string") {
      if (!isPtyIdField(fieldName)) return value;
      const resolved = this.resources?.terminals.resolve(value);
      if (!resolved) throw new Error(`Unknown terminal handle "${value}".`);
      return resolved;
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.restoreTerminalHandles(item, fieldName));
    }
    if (!isRecord(value)) {
      if (fieldName && isPtyIdField(fieldName) && value !== undefined) {
        throw new Error(`Terminal identifier field "${fieldName}" must be a session handle.`);
      }
      return value;
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [key, this.restoreTerminalHandles(item, key)]
    ));
  }

  private exposeTerminalHandles(value: unknown, bindNew: boolean): unknown {
    if (Array.isArray(value)) {
      return value.map((item) => this.exposeTerminalHandles(item, bindNew));
    }
    if (!isRecord(value)) return value;

    return Object.fromEntries(Object.entries(value).map(([key, item]) => {
      if (typeof item === "string" && isPtyIdField(key)) {
        const handle = bindNew
          ? this.resources?.terminals.bind(item)
          : this.resources?.terminals.toHandle(item);
        return [key, handle ?? item];
      }
      return [key, this.exposeTerminalHandles(item, bindNew)];
    }));
  }

  private exposeTextHandles(text: string, bindNew: boolean): string {
    const parsed = parseJson(text);
    if (parsed !== undefined) {
      return JSON.stringify(this.exposeTerminalHandles(parsed, bindNew));
    }

    if (!this.resources || this.resources.terminals.size === 0) return text;

    return text.replace(/[^\s"']+/g, (value) => this.resources?.terminals.toHandle(value) ?? value);
  }

}

function hasOperation(args: Record<string, unknown>, operation: string): boolean {
  return Object.values(args).some((value) => value === operation);
}

function isPtyIdField(key: string): boolean {
  return /^(?:pty|terminal)[_-]?id$/i.test(key);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export interface PiToolCallBatch {
  calls: ToolCall[];
  complete: () => void;
}

export class CapabilityGateway {
  private readonly piTools: PiToolAdapter;
  private readonly pending = new Map<string, {
    call: ToolCall;
    dispatched: boolean;
    resolve: (result: McpToolResult) => void;
  }>();
  private queuedCalls: ToolCall[] = [];
  private dispatchTimer: NodeJS.Immediate | null = null;
  private onToolCalls: ((batch: PiToolCallBatch) => void) | null = null;

  constructor(tools: ConstructorParameters<typeof PiToolAdapter>[0], resources?: SessionResources) {
    this.piTools = new PiToolAdapter(tools, resources);
  }

  public get hasPendingCalls(): boolean {
    return this.pending.size > 0;
  }

  public list(): ReturnType<PiToolAdapter["list"]> {
    const tools = this.piTools.list();
    debugLog("mcp", "MCP tool list:", tools.map((tool) => tool.name));
    return tools;
  }

  public matchesToolCatalog(tools: readonly Tool[]): boolean {
    return this.piTools.matchesToolCatalog(tools);
  }

  public setToolCallHandler(handler: ((batch: PiToolCallBatch) => void) | null): void {
    this.onToolCalls = handler;
    this.dispatchQueuedCalls();
  }

  public call(name: string, args: JsonObject): Promise<McpToolResult> {
    let toolCall: ToolCall | undefined;
    try {
      toolCall = this.piTools.createCall(name, args);
    } catch (error) {
      return Promise.resolve(toolError(error instanceof Error ? error.message : String(error)));
    }
    if (!toolCall) {
      return Promise.resolve(toolError(`Tool "${name}" is not registered in this session.`));
    }

    return new Promise((resolve) => {
      debugLog("mcp", "Queued Pi tool call", { id: toolCall.id, name: toolCall.name });
      this.pending.set(toolCall.id, { call: toolCall, dispatched: false, resolve });
      this.queuedCalls.push(toolCall);
      this.scheduleDispatch();
    });
  }

  public resolveToolResults(messages: readonly Message[], contextUpdate?: string): number {
    if (isDebugEnabled()) {
      debugLog("mcp", "Matching Pi tool results", {
        pending: [...this.pending.values()].map(({ call }) => ({ id: call.id, name: call.name })),
        results: messages.filter((message) => message.role === "toolResult")
          .map((message) => ({ id: message.toolCallId, name: message.toolName, isError: message.isError })),
      });
    }

    const messagesToResolve = messages.filter((message) => message.role === "toolResult");
    const ids = new Set<string>();
    for (const message of messagesToResolve) {
      if (ids.has(message.toolCallId)) throw new Error(`Duplicate tool result ID: ${message.toolCallId}`);
      ids.add(message.toolCallId);
      const pending = this.pending.get(message.toolCallId);
      if (!pending) throw new Error(`Unknown tool result ID: ${message.toolCallId}`);
      if (!pending.dispatched) throw new Error(`Tool result arrived before dispatch: ${message.toolCallId}`);
      if (message.toolName !== pending.call.name) {
        throw new Error(`Tool name mismatch for result: ${message.toolCallId}`);
      }
    }
    for (const [id, pending] of this.pending) {
      if (pending.dispatched && !ids.has(id)) throw new Error(`Missing tool result ID: ${id}`);
    }

    const converted = messagesToResolve.map((message) => {
      const pending = this.pending.get(message.toolCallId)!;
      let result: McpToolResult;
      try {
        result = this.piTools.toMcpResult(message, pending.call);
        if (isDebugEnabled()) {
          const source = JSON.stringify(message.content);
          const converted = JSON.stringify(result.content);
          debugLog("mcp", "Tool result conversion", {
            id: message.toolCallId,
            name: message.toolName,
            sourceBytes: Buffer.byteLength(source),
            convertedBytes: Buffer.byteLength(converted),
            sourceHash: createHash("sha256").update(source).digest("hex"),
            convertedHash: createHash("sha256").update(converted).digest("hex"),
          });
          debugArtifact("tool-result-conversion", { call: pending.call, source: message, converted: result });
        }
      } catch (error) {
        result = toolError(error instanceof Error ? error.message : String(error));
      }
      return { message, pending, result };
    });

    const last = converted.at(-1);
    if (last && contextUpdate !== undefined) {
      last.result.content.push({ type: "text", text: contextUpdate });
    }

    for (const { message, pending, result } of converted) {
      this.pending.delete(message.toolCallId);
      pending.resolve(result);
    }
    const resolved = converted.length;
    debugLog("mcp", "Pi tool results matched", { resolved, remaining: this.pending.size });
    return resolved;
  }

  public cancelPendingCalls(message: string): void {
    if (isDebugEnabled()) {
      debugLog("mcp", "Cancelling pending Pi tool calls", {
        reason: message,
        pending: [...this.pending.values()].map(({ call }) => ({ id: call.id, name: call.name })),
      });
    }

    if (this.dispatchTimer) {
      clearImmediate(this.dispatchTimer);
      this.dispatchTimer = null;
    }
    for (const pending of this.pending.values()) pending.resolve(toolError(message));
    this.pending.clear();
    this.queuedCalls = [];
  }

  private scheduleDispatch(): void {
    if (!this.onToolCalls || this.dispatchTimer) return;
    this.dispatchTimer = setImmediate(() => {
      this.dispatchTimer = null;
      this.dispatchQueuedCalls();
    });
  }

  private dispatchQueuedCalls(): void {
    if (!this.onToolCalls || this.queuedCalls.length === 0) return;
    const batch: PiToolCallBatch = {
      calls: this.queuedCalls.splice(0),
      complete: () => this.scheduleDispatch(),
    };

    for (const call of batch.calls) {
      const pending = this.pending.get(call.id);
      if (pending) pending.dispatched = true;
    }

    try {
      this.onToolCalls(batch);
    } catch (error) {
      for (const call of batch.calls) {
        const pending = this.pending.get(call.id);
        if (!pending) continue;
        this.pending.delete(call.id);
        pending.resolve(toolError(error instanceof Error ? error.message : String(error)));
      }
    }
  }
}

function toolError(message: string): McpToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}
