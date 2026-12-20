import assert from "node:assert/strict";
import test from "node:test";
import type { Context } from "@earendil-works/pi-ai";
import { DEFAULT_PROMPT_TEXT_BYTE_BUDGET, prepareBridgeMessages, prepareSystemMessages } from "./context-prompt.ts";
import { standaloneContext } from "./standalone-context.ts";

const summary = "You are a context summarization assistant.";
const history = `Opening ${"歷史🍐".repeat(20_000)} Recent`;
const prefix = `# Conversation\n${history}\n\n# Instructions\nKeep this instruction`;

for (const { name, systemPrompt, text, fold } of [
  { name: "turn prefix", systemPrompt: summary, text: prefix, fold: true },
  { name: "ordinary request with summary delimiters", systemPrompt: "Answer the user", text: prefix, fold: false },
  { name: "unknown summary format", systemPrompt: summary, text: history, fold: false },
  { name: "oversize instructions", systemPrompt: summary, text: `<conversation>\nshort\n</conversation>\n\n${history}`, fold: false },
]) {
  test(`standalone budget: ${name}`, () => {
    const context: Context = {
      systemPrompt,
      messages: [{ role: "user", content: [{ type: "text", text }], timestamp: 1 }],
    };
    const original = structuredClone(context);
    const system = prepareSystemMessages(context);

    const submission = standaloneContext(context, system);
    assert.deepEqual(context, original);
    if (!fold) {
      assert.throws(() => prepareBridgeMessages(submission, true, 0, system), /exceeds the 160000-byte context budget/);
      return;
    }

    const user = prepareBridgeMessages(submission, true, 0, system).at(-1);
    assert.ok(user?.role === "user" && Array.isArray(user.content));
    const [part] = user.content;
    assert.ok(part?.type === "text");
    assert.ok(Buffer.byteLength(part.text) <= DEFAULT_PROMPT_TEXT_BYTE_BUDGET);
    assert.ok(part.text.startsWith("# Conversation\nOpening "));
    assert.ok(part.text.endsWith(" Recent\n\n# Instructions\nKeep this instruction"));
    assert.match(part.text, /Middle of conversation omitted/);
    assert.doesNotMatch(part.text, /\uFFFD/);
  });
}
