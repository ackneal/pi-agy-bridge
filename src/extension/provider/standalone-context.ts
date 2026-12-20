import type { Context } from "@earendil-works/pi-ai";
import type { BridgeMessage, ContentPart } from "../drivers/types.ts";
import { DEFAULT_PROMPT_TEXT_BYTE_BUDGET } from "./context-prompt.ts";

// Pi serializes history and summary instructions into one user block. Only the
// conversation body is expendable; unknown formats keep the normal size guard.
function foldSummary(text: string): string {
  if (Buffer.byteLength(text) <= DEFAULT_PROMPT_TEXT_BYTE_BUDGET) return text;

  const tagged = text.startsWith("<conversation>\n");
  if (!tagged && !text.startsWith("# Conversation\n")) return text;
  const end = text.lastIndexOf(tagged ? "\n</conversation>\n\n" : "\n\n# Instructions\n");
  if (end < 0) return text;

  const opening = text.slice(0, text.indexOf("\n") + 1);
  const instructions = text.slice(end);
  const marker = "\n\n[Middle of conversation omitted due to prompt size limit]\n\n";
  const available = DEFAULT_PROMPT_TEXT_BYTE_BUDGET - Buffer.byteLength(opening + marker + instructions);
  if (available <= 0) return text;

  const history = Buffer.from(text.slice(opening.length, end));
  let head = Math.floor(available * 0.2);
  let tail = history.length - (available - head);
  // Move both cuts inward past UTF-8 continuation bytes.
  while (head > 0 && (history[head]! & 0xc0) === 0x80) head--;
  while (tail < history.length && (history[tail]! & 0xc0) === 0x80) tail++;
  return opening + history.toString("utf8", 0, head) + marker + history.toString("utf8", tail) + instructions;
}

export function standaloneContext(context: Context, systemMessages: readonly BridgeMessage[]): Context {
  const messages = context.messages.flatMap((message) => {
    if (message.role === "system") return [];
    const content = typeof message.content === "string" ? message.content
      : message.content.filter((part): part is ContentPart => part.type === "text" || part.type === "image");
    return [{ role: "user" as const, content, timestamp: message.timestamp }];
  });

  const system = systemMessages[0];
  const content = messages[0]?.content;
  if (system?.role === "system" && system.content.startsWith("You are a context summarization assistant.") &&
    messages.length === 1 && Array.isArray(content) && content.length === 1 && content[0]?.type === "text") {
    content[0] = { ...content[0], text: foldSummary(content[0].text) };
  }
  return { messages };
}
