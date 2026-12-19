import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Driver as CliDriver } from "../drivers/cli/driver.ts";
import { Bridge } from "./provider.ts";
import { AgyAuthentication } from "./auth.ts";
import { ProgressStatus } from "./progress.ts";
import { useAuthHomeFixture } from "./auth-home-fixture.ts";

useAuthHomeFixture();

test("shared progress restores active entries and ignores stale finish calls", async (t) => {
  for (const row of [
    { name: "nested completion", outerFirst: false, clear: false, expected: ["outer", "inner", "outer", undefined] },
    { name: "out of order completion", outerFirst: true, clear: false, expected: ["outer", "inner", undefined] },
    { name: "shutdown before completion", outerFirst: false, clear: true, expected: ["outer", "inner", undefined] },
  ]) {
    await t.test(row.name, () => {
      const messages: Array<string | undefined> = [];
      const progress = new ProgressStatus();
      const ui = { setStatus: (key: string, message: string | undefined) => {
        assert.equal(key, "agy-bridge");
        messages.push(message);
      } };
      const outer = progress.show(ui, "outer");
      const inner = progress.show(ui, "inner");
      if (row.clear) progress.clear();
      if (row.outerFirst) { outer(); inner(); }
      else { inner(); outer(); }
      outer();
      inner();
      assert.deepEqual(messages, row.expected);
    });
  }
});

test("changing a status UI restores pending operations on both UIs", async (t) => {
  for (const row of [
    { name: "restore pending doctors", pending: true, broken: false, expectedA: ["doctor A", "download", "doctor A"], expectedB: ["doctor B", "verify", "doctor B"] },
    { name: "clear without pending operations", pending: false, broken: false, expectedA: ["download", undefined], expectedB: ["verify", undefined] },
    { name: "failed old UI render does not block migration", pending: true, broken: true, expectedA: ["download"], expectedB: ["doctor B", "verify", "doctor B"] },
  ]) {
    await t.test(row.name, () => {
      const progress = new ProgressStatus();
      const aMessages: Array<string | undefined> = [];
      const bMessages: Array<string | undefined> = [];
      const uiA = { setStatus: (_key: string, message: string | undefined) => {
        if (row.broken && message === "doctor A") throw new Error("unavailable");
        aMessages.push(message);
      } };
      const uiB = { setStatus: (_key: string, message: string | undefined) => bMessages.push(message) };
      const id = Symbol();
      if (row.pending) {
        progress.show(uiA, "doctor A");
        progress.show(uiB, "doctor B");
      }

      progress.set(id, uiA, "download");
      progress.set(id, uiB, "verify");
      progress.set(id, uiB, undefined);
      progress.set(id, uiB, undefined);

      assert.deepEqual(aMessages, row.expectedA, row.name);
      assert.deepEqual(bMessages, row.expectedB, row.name);
    });
  }
});

test("undefined UI removes old status and UI errors do not prevent cleanup", async (t) => {
  for (const row of [
    { name: "undefined UI", uiThrows: false, expected: ["old", undefined] },
    { name: "throwing UI", uiThrows: true, expected: ["old"] },
  ]) {
    await t.test(row.name, () => {
      const progress = new ProgressStatus();
      const messages: Array<string | undefined> = [];
      const ui = { setStatus: (_key: string, message: string | undefined) => {
        if (row.uiThrows && message === undefined) throw new Error("unavailable");
        messages.push(message);
      } };
      const id = Symbol();

      progress.set(id, ui, "old");
      const displayed = progress.set(id, undefined, "new");
      progress.set(id, ui, undefined);

      assert.equal(displayed, false, "clearing an old UI does not display the new message");
      assert.deepEqual(messages, row.expected, row.name);
    });
  }
});

test("same-UI updates retain insertion priority", () => {
  const progress = new ProgressStatus();
  const messages: Array<string | undefined> = [];
  const ui = { setStatus: (_key: string, message: string | undefined) => messages.push(message) };
  const first = Symbol();
  const last = Symbol();

  progress.set(first, ui, "first");
  progress.set(last, ui, "last");
  progress.set(first, ui, "updated");

  assert.deepEqual(messages, ["first", "last", "last"]);
});

test("clearing progress clears every UI", () => {
  const progress = new ProgressStatus();
  const messages: Array<Array<string | undefined>> = [[], []];
  for (const output of messages) progress.show({ setStatus: (_key, message) => { output.push(message); } }, "active");
  progress.clear();
  assert.deepEqual(messages, [["active", undefined], ["active", undefined]]);
});

test("doctor progress is safe across context invalidation and shutdown", async (t) => {
  for (const scenario of [
    { name: "shutdown aborts pending doctor before invalidation", shutdown: true, replacement: true },
    { name: "isolated context invalidation retains captured UI", shutdown: false, replacement: false },
  ]) {
    await t.test(scenario.name, async (t) => {
      type Handler = (args: string, ctx: ExtensionCommandContext) => Promise<void>;
      const commands = new Map<string, Handler>();
      let shutdown!: () => Promise<void>;
      const sendMessage = t.mock.fn();
      const statuses = new Map<string, string | undefined>();
      const writes: Array<[string, string | undefined]> = [];
      const notify = t.mock.fn<ExtensionCommandContext["ui"]["notify"]>();
      const stderr = t.mock.method(console, "error", () => {});
      const ui = { notify, setStatus: (key: string, value?: string) => { writes.push([key, value]); statuses.set(key, value); } };
      const bridge = new Bridge({
        registerCommand: (name: string, command: { handler: Handler }) => commands.set(name, command.handler),
        registerProvider: () => {},
        on: (name: string, handler: () => Promise<void>) => { if (name === "session_shutdown") shutdown = handler; },
        sendMessage,
      } as unknown as ExtensionAPI, new CliDriver());
      let release!: () => void;
      let markEntered!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const entered = new Promise<void>((resolve) => { markEntered = resolve; });
      let pending: Promise<void> | undefined;
      t.after(async () => {
        release();
        await Promise.allSettled(pending ? [pending] : []);
        if (shutdown) await shutdown();
      });
      t.mock.method(AgyAuthentication.prototype, "detect", async () => undefined);
      t.mock.method(bridge.driver, "usage", async (signal: AbortSignal) => {
        assert.equal(signal.aborted, false);
        markEntered();
        await gate;
        return undefined;
      });
      t.mock.method(bridge.driver, "detectExecutable", () => undefined);
      bridge.start();
      let invalidated = false;
      const ctx = {
        get hasUI() { if (invalidated) throw new Error("context invalidated"); return true; },
        get ui() { if (invalidated) throw new Error("context invalidated"); return ui; },
      } as unknown as ExtensionCommandContext;

      pending = commands.get("agy-bridge:doctor")!("", ctx);
      await entered;
      assert.deepEqual(writes, [["agy-bridge", "Checking Antigravity CLI diagnostics…"]]);
      if (scenario.shutdown) await shutdown();
      invalidated = true;
      if (scenario.replacement) {
        statuses.set("agy-bridge", "New bridge operation");
      }
      const beforeLateCompletion = writes.length;
      release();
      await pending;

      assert.equal(stderr.mock.callCount(), scenario.shutdown ? 0 : 1);
      if (!scenario.shutdown) assert.match(stderr.mock.calls[0]!.arguments[0], /^agy-bridge doctor\n/);
      assert.equal(notify.mock.callCount(), 0, "invalidated contexts cannot receive notifications");
      assert.equal(sendMessage.mock.callCount(), 0);
      if (scenario.replacement) {
        assert.equal(statuses.get("agy-bridge"), "New bridge operation");
        assert.equal(writes.length, beforeLateCompletion, "shutdown cleanup must not overwrite replacement progress");
      } else {
        assert.equal(statuses.get("agy-bridge"), undefined);
        assert.equal(writes.length, beforeLateCompletion + 1, "cleanup uses the captured UI without reading stale context getters");
      }
    });
  }
});
