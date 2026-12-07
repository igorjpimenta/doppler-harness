// setup.test.mjs — the entry half of the bridge: every injection the
// config hook made, registered through the domain that owns it, plus the
// enforcement path unchanged. Same isolation as bridge.test.mjs: DOPPLER_HOME
// and HOME/XDG are faked so no test can reach the real personal root.
//
// Run with `node --test test/`.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import dopplerDefault, { setup } from "../../../../../plugins/opencode/doppler/doppler.ts";
import { rootWith, withRoot } from "../../../../helpers/harness.js";

// The host context, recorded: every registration lands in `captured`, every
// agent edit in `added`. event.subscribe returns an iterator that ends on
// abort, so setup's void'd loop settles when cleanup runs.
function mockCtx() {
  const captured = { toolBefore: null, evaluate: null, context: null, eventSubscribed: false };
  const added = { agents: [], skills: [] };
  const existing = new Set();
  return {
    captured,
    added,
    existing,
    agent: {
      transform: async (cb) =>
        cb({
          list: () => [],
          get: (id) => (existing.has(id) ? { id } : undefined),
          // The host materializes a default agent for an unknown id, then runs
          // the edit over that draft; the mock records the resulting agent.
          update: (id, fn) => {
            const agent = { id, name: id };
            fn(agent);
            added.agents.push(agent);
          },
        }),
    },
    permission: {
      hook: async (name, cb) => {
        if (name === "evaluate") captured.evaluate = cb;
      },
    },
    skill: {
      transform: async (cb) => cb({ add: (s) => added.skills.push(s) }),
    },
    session: {
      hook: async (name, cb) => {
        if (name === "context") captured.context = cb;
      },
    },
    tool: {
      hook: async (name, cb) => {
        if (name === "execute.before") captured.toolBefore = cb;
      },
    },
    event: {
      subscribe: ({ signal } = {}) => {
        captured.eventSubscribed = true;
        return {
          [Symbol.asyncIterator]() {
            return {
              next: () =>
                new Promise((resolve) => {
                  signal?.addEventListener("abort", () => resolve({ done: true, value: undefined }));
                }),
              return: async () => ({ done: true, value: undefined }),
            };
          },
        };
      },
    },
  };
}

test("the default export leads with setup and keeps server as the legacy path", () => {
  assert.equal(dopplerDefault.id, "doppler");
  assert.equal(typeof dopplerDefault.server, "function");
  assert.equal(dopplerDefault.setup, setup);
});

test("setup registers enforcement and the event subscription, and cleanup aborts", async () => {
  await withRoot({}, async () => {
    const ctx = mockCtx();
    const cleanup = await setup(ctx);
    assert.equal(typeof ctx.captured.toolBefore, "function", "execute.before registered");
    assert.equal(ctx.captured.eventSubscribed, true, "event subscription opened");
    assert.equal(typeof cleanup, "function");
    cleanup(); // must not throw; aborts the subscription loop
  });
});

test("a deny hook still stops a tool call through the entry", async () => {
  const denyHook = `#!/usr/bin/env node
import fs from "node:fs";
const payload = JSON.parse(fs.readFileSync(0, "utf8"));
process.stdout.write(JSON.stringify({ decision: "deny", reason: "hook says deny" }));
`;
  await withRoot({ hooks: {} }, async (home) => {
    fs.writeFileSync(path.join(home, "hooks", "deny.mjs"), denyHook);
    const ctx = mockCtx();
    await setup(ctx);
    assert.throws(
      () => ctx.captured.toolBefore({ tool: "bash", sessionID: "ses_1", input: { command: "ls" } }),
      /hook says deny/
    );
  });
});

test("with no hooks, enforcement is silent", async () => {
  await withRoot({}, async () => {
    const ctx = mockCtx();
    await setup(ctx);
    ctx.captured.toolBefore({ tool: "bash", sessionID: "ses_1", input: { command: "ls" } }); // must not throw
  });
});

test("the evaluate hook applies allowlist effects with last-match-wins", async () => {
  const allowlist = JSON.stringify({
    tools: { allow: ["webfetch"] },
    ask: [{ pattern: "rm -rf *" }],
    deny: [{ pattern: "rm -rf /" }],
  });
  await withRoot({ policy: { "allowlist.json": allowlist } }, async () => {
    const ctx = mockCtx();
    await setup(ctx);
    assert.equal(typeof ctx.captured.evaluate, "function", "evaluate registered");

    // tool allow, no pattern
    let ev = { action: "webfetch", resources: ["https://x.test"], effect: "deny" };
    ctx.captured.evaluate(ev);
    assert.equal(ev.effect, "allow");

    // bash pattern: ask wins over the untouched default
    ev = { action: "bash", resources: ["rm -rf /tmp/x"], effect: "allow" };
    ctx.captured.evaluate(ev);
    assert.equal(ev.effect, "ask");

    // deny outranks the overlapping ask (last match wins)
    ev = { action: "shell", resources: ["rm -rf /"], effect: "allow" };
    ctx.captured.evaluate(ev);
    assert.equal(ev.effect, "deny");

    // no doppler rule: the host's own decision stands
    ev = { action: "bash", resources: ["ls -la"], effect: "ask" };
    ctx.captured.evaluate(ev);
    assert.equal(ev.effect, "ask");
  });
});

test("personal agents are added with system prompts", async () => {
  const agentMd = `---
description: Reviews diffs
mode: subagent
model: opencode-go/muse-spark-1.3-contributor
---
Review the diff carefully.
`;
  await withRoot({}, async (home) => {
    fs.writeFileSync(path.join(home, "agents", "reviewer.md"), agentMd);
    const ctx = mockCtx();
    await setup(ctx);
    assert.equal(ctx.added.agents.length, 1, "one personal agent added");
    const a = ctx.added.agents[0];
    assert.equal(a.id, "doppler-reviewer");
    assert.equal(a.name, "doppler-reviewer");
    assert.match(a.system, /Review the diff carefully/);
    assert.equal(a.description, "Reviews diffs");
    assert.equal(a.mode, "subagent");
    assert.deepEqual(a.permissions, []);
    assert.deepEqual(a.model, { providerID: "opencode-go", id: "muse-spark-1.3-contributor" });
  });
});

test("an agent's model is decoded from provider/model#variant", async () => {
  const cases = [
    ["opencode-go/deepseek-v4.1-flash", null, { providerID: "opencode-go", id: "deepseek-v4.1-flash" }],
    ["opencode-go/deepseek-v4.1-flash#high", null, { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "high" }],
    ["opencode-go/glm-5.3-flash", "low", { providerID: "opencode-go", id: "glm-5.3-flash", variant: "low" }],
    ["not-a-model", null, undefined],
  ];
  for (const [model, variant, expected] of cases) {
    const lines = [`model: ${model}`, ...(variant ? [`variant: ${variant}`] : [])];
    await withRoot({}, async (home) => {
      fs.writeFileSync(path.join(home, "agents", "pinned.md"), `---\n${lines.join("\n")}\n---\nBody.\n`);
      const ctx = mockCtx();
      await setup(ctx);
      assert.deepEqual(ctx.added.agents[0].model, expected, model);
    });
  }
});

test("a tools list becomes deny rules on the current draft", async () => {
  const agentMd = `---
tools: [Read, Grep]
---
Read-only.
`;
  await withRoot({}, async (home) => {
    fs.writeFileSync(path.join(home, "agents", "reader.md"), agentMd);
    const ctx = mockCtx();
    await setup(ctx);
    const rules = ctx.added.agents[0].permissions;
    const denies = (action) => rules.some((r) => r.action === action && r.resource === "*" && r.effect === "deny");
    assert.equal(denies("edit"), true, "edit denied");
    assert.equal(denies("write"), true, "write denied");
    assert.equal(denies("bash"), true, "bash denied");
    assert.equal(denies("shell"), true, "shell spelling denied too");
    assert.equal(denies("task"), true, "subagent spawn denied");
    assert.equal(denies("read"), false, "read allowed");
    assert.equal(denies("grep"), false, "grep allowed");
  });
});

test("the root AGENTS.md is appended to every request when the user has none", async () => {
  await withRoot({ agentsMd: "Personal standing instructions." }, async () => {
    const ctx = mockCtx();
    await setup(ctx);
    assert.equal(typeof ctx.captured.context, "function", "context hook registered");
    const system = [];
    ctx.captured.context({ sessionID: "ses_1", system });
    assert.equal(system.length, 1);
    assert.equal(system[0].text, "Personal standing instructions.");
  });
});

test("a global AGENTS.md suppresses the root's, same precedence as V1", async () => {
  await withRoot({ agentsMd: "root wins?", globalAgentsMd: "user wins." }, async () => {
    const ctx = mockCtx();
    await setup(ctx);
    assert.equal(ctx.captured.context, null, "no context hook when the user has global instructions");
  });
});

test("skills are discovered from their roots with frontmatter names", async () => {
  const skill = `---
name: review
description: Review the diff for correctness
---
Skill body.
`;
  await withRoot({ skills: { review: skill } }, async () => {
    const ctx = mockCtx();
    await setup(ctx);
    assert.equal(ctx.added.skills.length, 1);
    const s = ctx.added.skills[0];
    assert.equal(s.id, "review");
    assert.equal(s.name, "review");
    assert.equal(s.description, "Review the diff for correctness");
    assert.match(s.content, /Skill body\./);
    assert.ok(String(s.path).endsWith(path.join("review", "SKILL.md")));
  });
});
