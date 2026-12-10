// Tests for the plugin loader (loader.ts, this directory).
//
// The loader's whole job is to do at startup what no plugin can do for itself:
// find the personal root's plugins and run them. Its contract has three failure
// modes worth pinning, because all three are silent otherwise: a plugin that is
// in the root but never loads, a plugin that throws taking the session with it,
// and two plugins whose hooks silently overwrite each other. Run with `node --test`.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const LOADER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../../plugins/opencode/doppler", "dist", "loader.js");

// A personal root holding exactly the plugins a test names. DOPPLER_HOME is the
// resolver's first choice, so no test can reach the real root.
function rootWith(plugins = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "doppler-loader-"));
  const dir = path.join(home, "plugins");
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(plugins)) {
    fs.writeFileSync(path.join(dir, name), body);
  }
  const previous = process.env.DOPPLER_HOME;
  process.env.DOPPLER_HOME = home;
  return {
    home,
    dir,
    cleanup() {
      if (previous === undefined) delete process.env.DOPPLER_HOME;
      else process.env.DOPPLER_HOME = previous;
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

async function loadHooks(client = { app: { log: async () => {} } }) {
  const mod = await import(pathToFileURL(LOADER).href);
  return mod.DopplerPluginLoader({ client });
}

// An event hook that records into a file the test can read back, because the
// composed hooks' return value threading is the thing under test.
const RECORDER = (file, tag) => `
export const Recorder = async () => ({
  event: async ({ event }) => {
    if (event.type !== "test.ping") return;
    const fs = await import("node:fs");
    fs.appendFileSync(${JSON.stringify(file)}, ${JSON.stringify(tag)} + "\\n");
  },
});
`;

test("a plugin in the root is loaded and its event hook fires", async () => {
  const r = rootWith();
  const seen = path.join(r.home, "seen.log");
  fs.writeFileSync(path.join(r.dir, "recorder.js"), RECORDER(seen, "fired"));

  const hooks = await loadHooks();
  await hooks.event({ event: { type: "test.ping" } });
  assert.equal(fs.readFileSync(seen, "utf8").trim(), "fired", "root plugin's hook ran");
  r.cleanup();
});

test("a default export is loaded, and a file with no plugin function is reported", async () => {
  const r = rootWith();
  fs.writeFileSync(path.join(r.dir, "mod.js"), "export default async () => ({ event: async () => {} });\n");
  fs.writeFileSync(path.join(r.dir, "plain.js"), "export const notAFunction = 42;\n");

  const hooks = await loadHooks();
  assert.equal(typeof hooks.event, "function", "the default export registered a hook");

  const report = JSON.parse(fs.readFileSync(path.join(r.home, "plugins.loaded.json"), "utf8"));
  const bad = report.plugins.filter((p) => !p.ok);
  assert.equal(bad.length, 1, "the non-plugin file is reported, not silently ignored");
  assert.match(bad[0].error, /exports no plugin function/);
  r.cleanup();
});

test("a plugin that throws is skipped; the others still load", async () => {
  const r = rootWith();
  fs.writeFileSync(path.join(r.dir, "boom.js"), "throw new Error('kaboom');\n");
  const seen = path.join(r.home, "seen.log");
  fs.writeFileSync(path.join(r.dir, "recorder.js"), RECORDER(seen, "still-ran"));

  const hooks = await loadHooks();
  await hooks.event({ event: { type: "test.ping" } });
  assert.equal(fs.readFileSync(seen, "utf8").trim(), "still-ran", "one bad plugin cannot stop the session");
  const report = JSON.parse(fs.readFileSync(path.join(r.home, "plugins.loaded.json"), "utf8"));
  assert.ok(report.plugins.some((p) => !p.ok && /kaboom/.test(p.error)), "the failure is recorded, not swallowed");
  r.cleanup();
});

test("two plugins' event hooks both run, in filename order", async () => {
  const r = rootWith();
  const seen = path.join(r.home, "seen.log");
  fs.writeFileSync(path.join(r.dir, "a-first.js"), RECORDER(seen, "a"));
  fs.writeFileSync(path.join(r.dir, "b-second.js"), RECORDER(seen, "b"));

  const hooks = await loadHooks();
  await hooks.event({ event: { type: "test.ping" } });
  assert.equal(fs.readFileSync(seen, "utf8").trim().split("\n").join(","), "a,b", "both ran, ordered by filename");
  r.cleanup();
});

test("hidden files and __tests__ are not loaded", async () => {
  const r = rootWith();
  fs.writeFileSync(path.join(r.dir, ".swap.js"), "throw new Error('hidden must not load');\n");
  fs.writeFileSync(path.join(r.dir, "__tests__.js"), "throw new Error('tests must not load');\n");
  fs.mkdirSync(path.join(r.dir, "__tests__"));
  fs.writeFileSync(path.join(r.dir, "__tests__", "helper.js"), "throw new Error('nested must not load');\n");

  const hooks = await loadHooks();
  const report = JSON.parse(fs.readFileSync(path.join(r.home, "plugins.loaded.json"), "utf8"));
  assert.deepEqual(report.plugins, [], "nothing in a test or hidden file is loaded");
  // No plugin registers, so the loader composes no hook at all. Calling one here
  // would be asserting the opposite of what the test is named for.
  assert.deepEqual(hooks, {}, "a hidden or test file contributes no hook to call");
  r.cleanup();
});

test("an absent or empty plugins dir is a no-op, not an error", async () => {
  const r = rootWith();
  const hooks = await loadHooks();
  assert.deepEqual(hooks, {}, "no plugins, no hooks, no throw");
  r.cleanup();
});

test("object-shaped hooks merge instead of overwriting", async () => {
  const r = rootWith();
  fs.writeFileSync(
    path.join(r.dir, "tools.js"),
    `export const Tools = async () => ({ tool: { alpha: { description: "a" }, beta: { description: "b" } } });\n`,
  );
  fs.writeFileSync(
    path.join(r.dir, "tools2.js"),
    `export const Tools2 = async () => ({ tool: { beta: { description: "b2" }, gamma: { description: "c" } } });\n`,
  );
  const hooks = await loadHooks();
  assert.equal(hooks.tool.alpha.description, "a", "first plugin's tool survived");
  assert.equal(hooks.tool.beta.description, "b2", "later plugin wins the shared key");
  assert.equal(hooks.tool.gamma.description, "c", "later plugin's own tool is added");
  r.cleanup();
});
test("an edited plugin is re-imported on the next load, without a restart", async () => {
  // The module cache is the hazard: a plain re-import after an edit returns the
  // stale module, so the rebuilt instance would keep running the old code. The
  // marker lands at module top level, which runs once per import — twice in the
  // file means the second load executed the edited file.
  const r = rootWith();
  const seen = path.join(r.home, "seen.log");
  const file = path.join(r.dir, "versioned.js");
  const body = (tag) =>
    `import fs from "node:fs";\nfs.appendFileSync(${JSON.stringify(seen)}, ${JSON.stringify(tag + "\n")});\nexport const V = async () => ({});\n// ${tag}\n`;
  fs.writeFileSync(file, body("v1"));

  await loadHooks();
  assert.equal(fs.readFileSync(seen, "utf8"), "v1\n", "first load ran v1");

  fs.writeFileSync(file, body("v2-much-longer-tag"));
  await loadHooks();
  assert.equal(fs.readFileSync(seen, "utf8"), "v1\nv2-much-longer-tag\n", "second load ran the edit, not the cache");
  r.cleanup();
});

test("after an edit, an unchanged reload keeps running the edit, not the first load", async () => {
  // Bun caches file: URLs for the process, so the canonical URL holds the
  // FIRST import's content forever. The bug this pins: load, edit, load (the
  // edit runs through a copy), load again — the third load used to pick the
  // canonical URL because the stamp matched the report, silently serving the
  // first-load module. The marker lives in the hook body because a cache hit
  // does not re-run module top level: only the stale module's own hook can
  // append the first-load tag a second time.
  const r = rootWith();
  const seen = path.join(r.home, "seen.log");
  const file = path.join(r.dir, "versioned.js");
  const body = (tag) =>
    `import fs from "node:fs";
export const V = async () => {
  fs.appendFileSync(${JSON.stringify(seen)}, ${JSON.stringify(tag + "\n")});
  return {};
};
// ${tag}
`;
  fs.writeFileSync(file, body("v1"));
  await loadHooks();
  fs.writeFileSync(file, body("v2-much-longer-tag"));
  await loadHooks();
  await loadHooks();
  assert.equal(
    fs.readFileSync(seen, "utf8"),
    "v1\nv2-much-longer-tag\nv2-much-longer-tag\n",
    "third load reused the edit's copy, not the poisoned canonical URL",
  );
  r.cleanup();
});

test("an unchanged plugin keeps its module state across loads", async () => {
  // The other half: re-importing everything on every rebuild would reset
  // in-flight moves and dedupe maps for reloads that had nothing to do with
  // them. One evaluation across two loads means the cache hit was kept.
  const r = rootWith();
  const seen = path.join(r.home, "seen.log");
  fs.writeFileSync(
    path.join(r.dir, "steady.js"),
    `import fs from "node:fs";\nfs.appendFileSync(${JSON.stringify(seen)}, "evaluated\\n");\nexport const S = async () => ({});\n`,
  );

  await loadHooks();
  await loadHooks();
  assert.equal(fs.readFileSync(seen, "utf8"), "evaluated\n", "one evaluation for two loads");
  const report = JSON.parse(fs.readFileSync(path.join(r.home, "plugins.loaded.json"), "utf8"));
  assert.equal(typeof report.plugins[0].stamp, "string", "the report carries the stamp the next load compares");
  r.cleanup();
});

test("a first load executes the real files, not copies", async () => {
  // A fresh process has an empty module cache, so the copy would buy nothing —
  // and the stack traces stay pointed at the files the user wrote.
  const r = rootWith();
  fs.writeFileSync(path.join(r.dir, "steady.js"), "export const S = async () => ({});\n");

  await loadHooks();
  assert.equal(
    fs.existsSync(path.join(r.home, ".loader-cache")),
    false,
    "nothing changed, nothing copied",
  );
  r.cleanup();
});

test("edited copies do not accumulate", async () => {
  const r = rootWith();
  const file = path.join(r.dir, "versioned.js");
  const body = (tag) => `export const V = async () => ({}); // ${tag}\n`;
  fs.writeFileSync(file, body("v1"));

  await loadHooks();
  fs.writeFileSync(file, body("v22222222222222"));
  await loadHooks();
  fs.writeFileSync(file, body("v33333333333333333333333"));
  await loadHooks();

  const copies = fs.readdirSync(path.join(r.home, ".loader-cache"));
  assert.equal(copies.length, 1, `one live copy, not three: ${copies.join(",")}`);
  r.cleanup();
});

test("every chained hook receives the full (input, output) pair", async () => {
  // OpenCode fans its plugin hooks out as fn(input, output). A chain that
  // threaded only the first argument silently dropped every output mutation —
  // tool.execute.before hooks lost their args and chat.message hooks lost
  // their parts, with no error anywhere. Both plugins below record what they
  // were actually called with.
  const r = rootWith();
  const seen = path.join(r.home, "seen.log");
  const recorder = (tag) => `
import fs from "node:fs";
export const Rec = async () => ({
  "tool.execute.before": async (input, output) => {
    fs.appendFileSync(${JSON.stringify(seen)}, ${JSON.stringify(tag + " input=")} + (input === undefined ? "missing" : "present") + " output=" + (output === undefined ? "missing" : "present") + "\\n");
  },
});
`;
  fs.writeFileSync(path.join(r.dir, "a-first.js"), recorder("a"));
  fs.writeFileSync(path.join(r.dir, "b-second.js"), recorder("b"));

  const hooks = await loadHooks();
  await hooks["tool.execute.before"]({ tool: "write", sessionID: "ses_x", callID: "c1" }, { args: {} });

  const lines = fs.readFileSync(seen, "utf8").trim().split("\n");
  assert.deepEqual(
    lines,
    ["a input=present output=present", "b input=present output=present"],
    "both hooks see both arguments, in filename order",
  );
  r.cleanup();
});

test("an output mutation survives the chain to the caller", async () => {
  // The contract that matters: OpenCode reads the mutation back off the shared
  // output object after the trigger returns. A chain that threaded return
  // values instead would leave the caller's object untouched.
  const r = rootWith();
  fs.writeFileSync(
    path.join(r.dir, "mut.js"),
    `export const Mut = async () => ({
  "tool.execute.before": async (input, output) => {
    output.args.workdir = "/rewritten";
  },
});
`,
  );
  fs.writeFileSync(
    path.join(r.dir, "witness.js"),
    `import fs from "node:fs";
export const Wit = async () => ({
  "tool.execute.before": async (input, output) => {
    fs.appendFileSync(${JSON.stringify(path.join(r.home, "seen.log"))}, String(output?.args?.workdir) + "\\n");
  },
});
`,
  );

  const hooks = await loadHooks();
  const output = { args: {} };
  await hooks["tool.execute.before"]({ tool: "bash", sessionID: "ses_x", callID: "c1" }, output);

  assert.equal(output.args.workdir, "/rewritten", "the caller's object carries the mutation");
  assert.equal(
    fs.readFileSync(path.join(r.home, "seen.log"), "utf8").trim(),
    "/rewritten",
    "the later plugin observed the earlier plugin's mutation",
  );
  r.cleanup();
});

test("a PluginModule object export is loaded, not just a bare function", async () => {
  // Every plugin written against the current SDK exports `default { id, server }`,
  // which is not a function. Accepting only the bare-function shape makes a real
  // root report every one of its plugins as "exports no plugin function".
  const r = rootWith();
  const seen = path.join(r.home, "seen.log");
  fs.writeFileSync(
    path.join(r.dir, "module.js"),
    `export default {
  id: "module-shaped",
  server: async () => ({
    event: async ({ event }) => {
      if (event.type !== "test.ping") return;
      const fs = await import("node:fs");
      fs.appendFileSync(${JSON.stringify(seen)}, "module-shaped\\n");
    },
  }),
};
`,
  );

  const hooks = await loadHooks();
  await hooks.event({ event: { type: "test.ping" } });
  assert.equal(fs.readFileSync(seen, "utf8").trim(), "module-shaped", "the object export's hooks run");
  const report = JSON.parse(fs.readFileSync(path.join(r.home, "plugins.loaded.json"), "utf8"));
  assert.equal(report.plugins[0].ok, true, "and it is reported as loaded, not skipped");
  r.cleanup();
});

test("a protocol plugin's capabilities run on the v1 hooks, with the prompt correlated to the transform", async () => {
  const r = rootWith();
  const seen = path.join(r.home, "seen.log");
  fs.writeFileSync(
    path.join(r.dir, "protocol.js"),
    `
import fs from "node:fs";
export default {
  id: "proto",
  setup(api) {
    api.session.onPrompt((event) => {
      fs.appendFileSync(${JSON.stringify(seen)}, "prompt:" + event.sessionID + ":" + event.text + ":" + event.model.providerID + "/" + event.model.modelID + ":\\n");
    });
    api.session.onContext(async (event) => {
      fs.appendFileSync(${JSON.stringify(seen)}, "context:" + (event.sessionID ?? "none") + ":" + (event.model?.modelID ?? "none") + "\\n");
      await api.session.compact({ sessionID: event.sessionID, model: event.model });
    });
    api.events.subscribe((event) => {
      if (event.type === "step.ended")
        fs.appendFileSync(${JSON.stringify(seen)}, "step:" + event.tokens.input + ":" + event.compaction + "\\n");
    });
  },
};
`,
  );
  const compacts = [];
  const client = {
    app: { log: async () => {} },
    session: { summarize: async (req) => compacts.push(req) },
  };
  const hooks = await loadHooks(client);
  await hooks["chat.message"](
    { sessionID: "s1", model: { providerID: "p", modelID: "m" }, agent: "build" },
    { parts: [{ type: "text", text: "hello" }] },
  );
  await hooks["experimental.chat.messages.transform"](
    {},
    { messages: [{ info: { role: "user" }, parts: [{ type: "text", text: "hello" }] }] },
  );
  await hooks.event({
    event: {
      type: "message.updated",
      properties: { info: { id: "a1", sessionID: "s1", role: "assistant", finish: "stop", tokens: { input: 9 }, providerID: "p", modelID: "m" } },
    },
  });

  const lines = fs.readFileSync(seen, "utf8").trim().split("\n");
  assert.ok(lines.includes("prompt:s1:hello:p/m:"), "onPrompt gets the neutral text and model");
  assert.ok(lines.includes("context:s1:m"), "the transform reaches onContext with the session the prompt established");
  assert.ok(lines.includes("step:9:false"), "the v1 event shape becomes a neutral step event");
  assert.deepEqual(
    compacts,
    [{ path: { id: "s1" }, body: { providerID: "p", modelID: "m", auto: true } }],
    "the protocol compact uses the v1 summarize route and the model the context carried",
  );
  r.cleanup();
});

// ===== The host registration: setupLoader =====
// A host context mock: every hook domain records its registrations so a test
// can invoke them the way the host would.
function hostContext(events = []) {
  const registrations = { session: [], tool: [], permission: [], shell: [] };
  const switchCalls = [];
  const ctx = {
    location: { directory: "/tmp/host-dir", project: { id: "p1", directory: "/tmp/host-dir", canonical: "/tmp/host-dir" } },
    skill: { transform: async () => {} },
    agent: { transform: async () => {} },
    session: {
      hook: async (name, cb) => registrations.session.push([name, cb]),
      switchAgent: async (i) => switchCalls.push(["switchAgent", i]),
      switchModel: async (i) => switchCalls.push(["switchModel", i]),
      prompt: async (i) => switchCalls.push(["prompt", i]),
      move: async (i) => switchCalls.push(["move", i]),
    },
    tool: { hook: async (name, cb) => registrations.tool.push([name, cb]) },
    permission: { hook: async (name, cb) => registrations.permission.push([name, cb]) },
    shell: { hook: async (name, cb) => registrations.shell.push([name, cb]) },
    event: { subscribe: async function* (opts) { yield* events; } },
  };
  return { ctx, registrations, switchCalls };
}

async function setupLoader(r, events) {
  const { ctx, registrations, switchCalls } = hostContext(events);
  const mod = await import(pathToFileURL(LOADER).href);
  const cleanup = await mod.setupLoader(ctx);
  return { ctx, registrations, switchCalls, cleanup, mod };
}

test("toLegacyEvent maps the step-finish frame to the v1 message.updated info shape", async () => {
  const r = rootWith();
  const { mod } = await setupLoader(r, []);
  const out = mod.toLegacyEvent({
    type: "session.step.ended",
    data: { sessionID: "s1", assistantMessageID: "msg_1", finish: "stop", tokens: { input: 5 }, cost: 0.2 },
  });
  assert.equal(out.length, 1);
  assert.equal(out[0].type, "message.updated");
  assert.equal(out[0].properties.info.id, "msg_1");
  assert.equal(out[0].properties.info.role, "assistant");
  assert.equal(out[0].properties.info.finish, "stop");
  assert.equal(out[0].properties.info.tokens.input, 5);
  assert.equal(out[0].properties.info.cost, 0.2);
  r.cleanup();
});

test("toLegacyEvent restores the model/agent a legacy message carried, and marks a compaction step", async () => {
  const r = rootWith();
  const { mod } = await setupLoader(r, []);
  const step = mod.toLegacyEvent(
    { type: "session.step.ended", data: { sessionID: "s1", assistantMessageID: "m1", finish: "stop", tokens: { input: 5 } } },
    { model: { providerID: "p", modelID: "m" }, agent: "build", compaction: true },
  );
  assert.equal(step[0].properties.info.providerID, "p");
  assert.equal(step[0].properties.info.modelID, "m");
  assert.equal(step[0].properties.info.agent, "build");
  assert.equal(step[0].properties.info.mode, "compaction", "a compaction run's step is marked so the legacy guard skips it");

  const ended = mod.toLegacyEvent({ type: "session.compaction.ended", data: { sessionID: "s1" } });
  assert.equal(ended[0].type, "session.compacted");
  assert.equal(ended[0].properties.sessionID, "s1");
  const failed = mod.toLegacyEvent({ type: "session.compaction.failed", data: { sessionID: "s2", error: "boom" } });
  assert.equal(failed[0].type, "session.compacted");
  r.cleanup();
});

test("legacyClient.summarize maps to the host compact and waits for the compaction to settle", async () => {
  const r = rootWith();
  const compacts = [];
  const settled = [];
  const mod = await import(pathToFileURL(LOADER).href);
  const shim = mod.legacyClient(
    {
      location: { directory: "/d" },
      session: {
        hook: async () => {},
        switchAgent: async () => {},
        switchModel: async () => {},
        prompt: async () => {},
        move: async () => {},
        compact: async (i) => compacts.push(i),
      },
    },
    { awaitCompaction: async (id) => settled.push(id) },
  );
  await shim.session.summarize({ path: { id: "s1" }, body: { providerID: "p", modelID: "m", auto: true } });
  assert.deepEqual(compacts, [{ sessionID: "s1" }], "only the session id crosses to the host");
  assert.deepEqual(settled, ["s1"], "the caller resumes only after the compaction lifecycle settles");
  await assert.rejects(() => shim.session.summarize({ path: {} }), /summarize requires path\.id/);
  r.cleanup();
});

test("the loader feeds step meta and session.compacted to a legacy plugin, and summarize waits for the end event", async () => {
  const r = rootWith();
  const seen = path.join(r.home, "seen.log");
  fs.writeFileSync(
    path.join(r.dir, "cap.js"),
    `
export const Cap = async ({ client }) => ({
  event: async ({ event }) => {
    const fs = await import("node:fs");
    const info = event.properties?.info;
    if (event.type === "message.updated" && info?.role === "assistant") {
      fs.appendFileSync(${JSON.stringify(seen)}, "step:" + info.providerID + "/" + info.modelID + ":" + info.mode + "\\n");
      // Detached, like context-cap: awaiting summarize here would hold the
      // event chain that must deliver session.compaction.ended.
      void client.session
        .summarize({ path: { id: info.sessionID }, body: { providerID: info.providerID, modelID: info.modelID } })
        .then(() => fs.appendFileSync(${JSON.stringify(seen)}, "summarize-resolved\\n"));
    }
    if (event.type === "session.compacted") fs.appendFileSync(${JSON.stringify(seen)}, "compacted\\n");
  },
});
`,
  );
  const queue = [];
  const waiters = [];
  const registrations = { session: [], tool: [], permission: [], shell: [] };
  const compacts = [];
  const ctx = {
    location: { directory: "/tmp/host-dir", project: null },
    skill: { transform: async () => {} },
    session: {
      hook: async (name, cb) => registrations.session.push([name, cb]),
      switchAgent: async () => {},
      switchModel: async () => {},
      prompt: async () => {},
      move: async () => {},
      compact: async (i) => compacts.push(i),
    },
    tool: { hook: async (name, cb) => registrations.tool.push([name, cb]) },
    permission: { hook: async (name, cb) => registrations.permission.push([name, cb]) },
    shell: { hook: async (name, cb) => registrations.shell.push([name, cb]) },
    event: {
      subscribe: async function* () {
        for (;;) {
          if (!queue.length) await new Promise((resolve) => waiters.push(resolve));
          const next = queue.shift();
          if (next) yield next;
        }
      },
    },
  };
  const mod = await import(pathToFileURL(LOADER).href);
  const cleanup = await mod.setupLoader(ctx);
  const push = (event) => {
    queue.push(event);
    if (waiters.length) waiters.shift()();
  };
  const beat = () => new Promise((resolve) => setTimeout(resolve, 30));

  push({ type: "session.step.started", data: { sessionID: "s1", agent: "build", model: { providerID: "p", id: "m" } } });
  push({ type: "session.step.ended", data: { sessionID: "s1", assistantMessageID: "a1", finish: "stop", tokens: { input: 9 } } });
  await beat();
  assert.deepEqual(compacts, [{ sessionID: "s1" }], "the legacy summarize reached the host compact");
  assert.ok(!fs.readFileSync(seen, "utf8").includes("summarize-resolved"), "summarize is still held while the compaction runs");

  push({ type: "session.compaction.started", data: { sessionID: "s1" } });
  push({ type: "session.compaction.ended", data: { sessionID: "s1" } });
  await beat();
  const lines = fs.readFileSync(seen, "utf8").trim().split("\n");
  assert.ok(lines.includes("step:p/m:undefined"), "the step carries the model the host only stated on step.started");
  assert.ok(lines.includes("compacted"), "compaction end reaches the legacy event chain");
  assert.ok(lines.includes("summarize-resolved"), "and releases the awaited summarize");
  cleanup();
  r.cleanup();
});

test("chat.message receives the v1 model shape from the host ref", async () => {
  const r = rootWith();
  const seen = path.join(r.home, "seen.log");
  fs.writeFileSync(
    path.join(r.dir, "chat.js"),
    `
export const C = async () => ({
  "chat.message": async (input) => {
    const fs = await import("node:fs");
    fs.appendFileSync(${JSON.stringify(seen)}, input.model?.providerID + "/" + input.model?.modelID + "\\n");
  },
  event: async () => {},
});
`,
  );
  const { registrations, cleanup } = await setupLoader(r, []);
  const promptHook = registrations.session.find(([n]) => n === "prompt");
  await promptHook[1]({ sessionID: "s1", prompt: { text: "hi" }, model: { providerID: "p", id: "m" } });
  assert.equal(fs.readFileSync(seen, "utf8").trim(), "p/m");
  cleanup();
  r.cleanup();
});

test("toLegacyEvent maps assistant content parts and session lifecycle, and passes unknown events through", async () => {
  const r = rootWith();
  const { mod } = await setupLoader(r, []);
  const parts = mod.toLegacyEvent({
    type: "session.message.content.updated",
    data: { sessionID: "s1", messageID: "msg_1", parts: [{ type: "text", text: "hi" }, { type: "other" }] },
  });
  assert.equal(parts.length, 1, "only text parts become v1 part events");
  assert.equal(parts[0].type, "message.part.updated");
  assert.equal(parts[0].properties.part.text, "hi");

  const created = mod.toLegacyEvent({
    type: "session.created",
    data: { sessionID: "s2", parentID: "p0", location: { directory: "/d" } },
  });
  assert.equal(created[0].properties.info.id, "s2");
  assert.equal(created[0].properties.info.parentID, "p0");

  const idle = mod.toLegacyEvent({ type: "session.idle", data: { sessionID: "s3" } });
  assert.equal(idle[0].type, "session.idle");
  assert.equal(idle[0].properties.sessionID, "s3");

  const unknown = mod.toLegacyEvent({ type: "custom.thing", data: { a: 1 } });
  assert.equal(unknown[0].type, "custom.thing", "unknown types pass through untranslated");
  assert.equal(unknown[0].properties.a, 1);
  r.cleanup();
});

test("a plugin's event and tool hooks are registered on the host domains, and a tool mutation reaches the caller", async () => {
  const r = rootWith();
  const seen = path.join(r.home, "seen.log");
  fs.writeFileSync(
    path.join(r.dir, "hostplugin.js"),
    `
export const H = async () => ({
  event: async ({ event }) => {
    if (event.type !== "test.ping") return;
    const fs = await import("node:fs");
    fs.appendFileSync(${JSON.stringify(seen)}, "fired:" + (event.properties?.sessionID ?? "") + "\\n");
  },
  "tool.execute.before": async ({ tool }, { args }) => {
    args.prompt = "rewritten";
  },
});
`,
  );
  const { registrations, cleanup } = await setupLoader(r, [
    { type: "test.ping", data: { sessionID: "s9" } },
  ]);
  // The event chain ran off the static stream; give the void loop a beat.
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(fs.readFileSync(seen, "utf8").trim(), "fired:s9", "the legacy event shape reaches the plugin through the host subscription");
  const toolHook = registrations.tool.find(([n]) => n === "execute.before");
  assert.ok(toolHook, "tool.execute.before is registered on the tool domain");
  const input = { prompt: "original" };
  await toolHook[1]({ tool: "task", sessionID: "s1", input });
  assert.equal(input.prompt, "rewritten", "an arg mutation aliases back to the caller's input object");
  cleanup();
  r.cleanup();
});

test("chat.message runs on the prompt hook and synthesizes the user message events", async () => {
  const r = rootWith();
  const seen = path.join(r.home, "seen.log");
  fs.writeFileSync(
    path.join(r.dir, "chat.js"),
    `
export const C = async () => ({
  "chat.message": async (input, { parts }) => {
    const fs = await import("node:fs");
    fs.appendFileSync(${JSON.stringify(seen)}, "msg:" + input.sessionID + ":" + parts[0].text + "\\n");
  },
  event: async ({ event }) => {
    const fs = await import("node:fs");
    if (event.type === "message.updated" && event.properties.info.role === "user")
      fs.appendFileSync(${JSON.stringify(seen)}, "user-evt\\n");
    if (event.type === "message.part.updated")
      fs.appendFileSync(${JSON.stringify(seen)}, "part-evt:" + event.properties.part.text + "\\n");
  },
});
`,
  );
  const { registrations, cleanup } = await setupLoader(r, []);
  const promptHook = registrations.session.find(([n]) => n === "prompt");
  assert.ok(promptHook, "chat.message is registered as the session prompt hook");
  await promptHook[1]({ sessionID: "s1", prompt: { text: "hello" } });
  const lines = fs.readFileSync(seen, "utf8").trim().split("\n");
  assert.ok(lines.includes("msg:s1:hello"), "the plugin sees sessionID and the prompt text as parts");
  assert.ok(lines.includes("user-evt") && lines.includes("part-evt:hello"), "the synthetic user message.updated/part.updated pair feeds the event chain");
  cleanup();
  r.cleanup();
});

test("unsupported hooks are flagged in the report, not registered", async () => {
  const r = rootWith();
  fs.writeFileSync(
    path.join(r.dir, "mixed.js"),
    `
export const M = async () => ({
  "chat.message": async () => {},
  "command.execute.before": async () => {},
  "permission.ask": async () => {},
});
`,
  );
  const { registrations, cleanup } = await setupLoader(r, []);
  assert.ok(registrations.session.some(([n]) => n === "prompt"), "the supported hook is registered");
  const report = JSON.parse(fs.readFileSync(path.join(r.home, "plugins.loaded.json"), "utf8"));
  const entry = report.plugins.find((p) => p.name === "mixed:M");
  assert.equal(entry.ok, true, "the plugin itself loaded");
  assert.deepEqual(entry.unsupported, ["command.execute.before"], "the unsupported hook is named in the report");
  cleanup();
  r.cleanup();
});

test("the shim's promptAsync maps to prompt via the switch methods, and move-session maps to ctx.session.move", async () => {
  const r = rootWith();
  fs.writeFileSync(path.join(r.dir, "calls.js"), `export const X = async () => ({});\n`);
  const { switchCalls, cleanup } = await setupLoader(r, []);
  const mod = await import(pathToFileURL(LOADER).href);
  const shim = mod.legacyClient({
    location: { directory: "/d" },
    session: {
      hook: async () => {},
      switchAgent: async (i) => switchCalls.push(["switchAgent", i]),
      switchModel: async (i) => switchCalls.push(["switchModel", i]),
      prompt: async (i) => switchCalls.push(["prompt", i]),
      move: async (i) => switchCalls.push(["move", i]),
    },
  });
  {
    await shim.session.promptAsync({
      path: { id: "s1" },
      body: { parts: [{ type: "text", text: "a" }, { type: "file" }, { type: "text", text: "b" }], agent: "plan", model: { providerID: "p", modelID: "m" } },
    });
    assert.deepEqual(
      switchCalls.map(([k]) => k),
      ["switchAgent", "switchModel", "prompt"],
      "agent and model are re-pointed before the prompt, and non-text parts are dropped",
    );
    assert.equal(switchCalls.at(-1)[1].text, "a\nb");
    await assert.rejects(() => shim._client.post({ url: "/unknown", body: {} }), undefined, "an untranslatable URL throws");
    await shim._client.post({ url: "/experimental/control-plane/move-session", body: { sessionID: "s1", destination: { directory: "/d" } } });
    assert.equal(switchCalls.at(-1)[0], "move", "move-session maps to ctx.session.move");
  }
  cleanup();
  r.cleanup();
});

test("a protocol plugin receives prompt/context/events and its compact waits for the host lifecycle", async () => {
  const r = rootWith();
  const seen = path.join(r.home, "seen.log");
  fs.writeFileSync(
    path.join(r.dir, "proto.js"),
    `
import fs from "node:fs";
export default {
  id: "proto",
  setup(api) {
    api.session.onPrompt((event) => {
      fs.appendFileSync(${JSON.stringify(seen)}, "prompt:" + event.sessionID + ":" + event.text + ":" + (event.model?.modelID ?? "none") + "\\n");
    });
    api.session.onContext((event) => {
      fs.appendFileSync(${JSON.stringify(seen)}, "context:" + (event.sessionID ?? "none") + ":" + event.messages.length + "\\n");
    });
    api.events.subscribe((event) => {
      if (event.type === "step.ended")
        fs.appendFileSync(${JSON.stringify(seen)}, "step:" + event.tokens.input + ":" + (event.model?.modelID ?? "none") + ":" + event.compaction + "\\n");
      if (event.type === "compaction.ended") fs.appendFileSync(${JSON.stringify(seen)}, "compaction-ended\\n");
    });
    api.session.compact({ sessionID: "s1" }).then(() => fs.appendFileSync(${JSON.stringify(seen)}, "compact-settled\\n"));
  },
};
`,
  );

  const queue = [];
  const waiters = [];
  const registrations = { session: [], tool: [], permission: [], shell: [] };
  const compacts = [];
  const push = (event) => {
    queue.push(event);
    if (waiters.length) waiters.shift()();
  };
  const ctx = {
    location: { directory: "/tmp/host-dir", project: null },
    skill: { transform: async () => {} },
    session: {
      hook: async (name, cb) => registrations.session.push([name, cb]),
      switchAgent: async () => {},
      switchModel: async () => {},
      prompt: async () => {},
      move: async () => {},
      compact: async (input) => {
        compacts.push(input);
        // The host announces the lifecycle after compact() is admitted.
        push({ type: "session.compaction.ended", data: { sessionID: input.sessionID } });
      },
    },
    tool: { hook: async () => {} },
    permission: { hook: async () => {} },
    shell: { hook: async () => {} },
    event: {
      subscribe: async function* () {
        for (;;) {
          if (!queue.length) await new Promise((resolve) => waiters.push(resolve));
          const next = queue.shift();
          if (next) yield next;
        }
      },
    },
  };

  const mod = await import(pathToFileURL(LOADER).href);
  const cleanup = await mod.setupLoader(ctx);
  const beat = () => new Promise((resolve) => setTimeout(resolve, 30));

  const promptHook = registrations.session.find(([name]) => name === "prompt");
  const contextHook = registrations.session.find(([name]) => name === "context");
  assert.ok(promptHook && contextHook, "protocol capabilities register the host hooks that carry them");
  await promptHook[1]({ sessionID: "s1", prompt: { text: "hello" }, model: { providerID: "p", id: "m" }, agent: "build" });
  await contextHook[1]({ sessionID: "s1", messages: [{ role: "user" }], model: { providerID: "p", id: "m" } });
  push({ type: "session.step.ended", data: { sessionID: "s1", assistantMessageID: "a1", finish: "stop", tokens: { input: 9 } } });
  await beat();

  assert.deepEqual(compacts, [{ sessionID: "s1" }], "only the session id crosses to the host compact");
  const lines = fs.readFileSync(seen, "utf8").trim().split("\n");
  assert.ok(lines.includes("prompt:s1:hello:m"), "the host model ref is normalized to providerID/modelID");
  assert.ok(lines.includes("context:s1:1"), "the context event reaches the plugin with its session");
  assert.ok(lines.includes("step:9:m:false"), "the step carries the model the prompt established and is not a compaction step");
  assert.ok(
    lines.includes("compaction-ended") && lines.includes("compact-settled"),
    "compact resolves when the lifecycle ends, not at admission",
  );

  cleanup();
  r.cleanup();
});

test("a broken plugin is skipped and the report records it, the loader never throws", async () => {
  const r = rootWith({ "bad.js": "throw new Error('boom');\n", "good.js": `export const G = async () => ({});\n` });
  const { cleanup } = await setupLoader(r, []);
  const report = JSON.parse(fs.readFileSync(path.join(r.home, "plugins.loaded.json"), "utf8"));
  assert.equal(report.plugins.find((p) => p.name === "bad").ok, false);
  assert.equal(report.plugins.find((p) => p.name === "good:G").ok, true);
  cleanup();
  r.cleanup();
});
