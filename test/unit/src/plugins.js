// plugins.test.mjs — src/plugins.ts: the harness-neutral plugin protocol.
//
// The point under test is that a plugin names capabilities, never a host hook,
// and that the host routes each capability to the plugin that registered it.
import assert from "node:assert/strict";
import test from "node:test";

import { createPluginHost, isProtocolPlugin } from "../../../src/plugins.ts";

test("the host routes each capability, and forwards log and compact with the plugin id", async () => {
  const calls = [];
  const host = createPluginHost({
    compact: async (input) => calls.push(["compact", input]),
    log: (entry) => calls.push(["log", entry]),
  });
  const api = host.api("cap");
  api.log("info", "armed");
  api.session.onPrompt((event) => calls.push(["prompt", event.sessionID]));
  api.session.onContext((event) => calls.push(["context", event.sessionID]));
  api.events.subscribe((event) => calls.push(["event", event.type]));

  await api.session.compact({ sessionID: "s1", model: { providerID: "p", modelID: "m" } });
  await host.emitPrompt({ sessionID: "s1", text: "hi" });
  await host.emitContext({ sessionID: "s1", messages: [] });
  await host.emitEvent({ type: "session.idle", sessionID: "s1" });

  assert.deepEqual(calls, [
    ["log", { plugin: "cap", level: "info", message: "armed" }],
    ["compact", { sessionID: "s1", model: { providerID: "p", modelID: "m" } }],
    ["prompt", "s1"],
    ["context", "s1"],
    ["event", "session.idle"],
  ]);
  assert.equal(host.size, 3, "every registration counts toward the adapter's stream decision");
  assert.equal(host.has("prompt"), true);
  assert.equal(host.has("context"), true);
  assert.equal(host.has("event"), true);
});

test("handlers run in registration order, across plugins", async () => {
  const order = [];
  const host = createPluginHost({ compact: async () => {} });
  host.api("a").session.onPrompt(() => order.push("a"));
  host.api("b").session.onPrompt(() => order.push("b"));
  await host.emitPrompt({ sessionID: "s1", text: "hi" });
  assert.deepEqual(order, ["a", "b"]);
});

test("unsubscribe removes one handler and leaves the others", async () => {
  const seen = [];
  const host = createPluginHost({ compact: async () => {} });
  const api = host.api("one");
  const off = api.events.subscribe(() => seen.push("off"));
  api.events.subscribe(() => seen.push("stays"));

  await host.emitEvent({ type: "session.idle", sessionID: "s1" });
  off();
  await host.emitEvent({ type: "session.idle", sessionID: "s1" });
  assert.deepEqual(seen, ["off", "stays", "stays"]);
  assert.equal(host.size, 1);
});

test("dispose stops delivery and rejects a late compact", async () => {
  const seen = [];
  const host = createPluginHost({ compact: async () => seen.push("compact") });
  const api = host.api("one");
  api.session.onPrompt(() => seen.push("prompt"));
  host.dispose();

  await host.emitPrompt({ sessionID: "s1", text: "hi" });
  await assert.rejects(() => api.session.compact({ sessionID: "s1" }), /disposed/);
  assert.deepEqual(seen, [], "a disposed host reaches no handler");
  assert.equal(host.size, 0);
});

test("the protocol marker accepts { id, setup } and rejects the host shapes", () => {
  assert.equal(isProtocolPlugin({ id: "p", setup() {} }), true);
  assert.equal(isProtocolPlugin({ id: "p", server() {} }), false);
  assert.equal(isProtocolPlugin({ id: "p" }), false);
  assert.equal(isProtocolPlugin(null), false);
});
