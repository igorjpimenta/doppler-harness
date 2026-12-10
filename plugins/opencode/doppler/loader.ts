// doppler → OpenCode plugin loader. Engine-owned: read in place, never copied.
// The host builds its plugin list before any plugin runs, so the personal
// root's plugins cannot register themselves — this entry discovers them at
// load time, in filename order, and a broken one never stops the session.
// Legacy (v1) hosts call the bare-function export and get a hooks object;
// the current host reaches the same discovery through setup(), which
// translates the legacy hook vocabulary onto its domains — anything without
// a counterpart is reported, never silently dropped. A protocol plugin
// (`{ id, setup }`, src/plugins.ts) is recognized on both paths: the adapter
// maps its neutral capabilities onto whatever the host calls them.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { Plugin, PluginInput } from "@opencode-ai/plugin";

import {
  createPluginHost,
  isProtocolPlugin,
  type ContextEvent,
  type ModelRef,
  type PluginEvent,
  type PromptEvent,
  type ProtocolPlugin,
} from "../../../src/plugins.ts";
import { report as reportLog } from "../../../src/report.ts";

import { engineLoadedHash, stageEngineUpdate } from "./engine-update.ts";

// Where the personal root is, resolved the same way the bridge resolves it:
// DOPPLER_HOME first (tests and alternate installs), else the pointer the
// installer writes, else the default home. Per call — the module is imported
// before anything can set the environment.
function personalRoot() {
  if (process.env.DOPPLER_HOME) return process.env.DOPPLER_HOME;
  try {
    const m = JSON.parse(
      fs.readFileSync(path.join(os.homedir(), ".doppler", "opencode.json"), "utf8"),
    );
    if (typeof m?.home === "string" && m.home) return m.home;
  } catch {
    // fall through to the default
  }
  return path.join(os.homedir(), ".doppler");
}

// The plugins directory, when it has anything in it. An absent or empty root is
// not a condition to report: a user who keeps no plugins has nothing to hear
// about, and the loader must be a no-op for them.
const PLUGIN_EXT = new Set([".js", ".mjs", ".ts"]);

// The v1 summarize response failed around five minutes in while the server kept
// compacting. Match that ceiling: a lost compaction event delays the caller, it
// does not wedge the session forever.
const COMPACTION_WAIT_MS = 5 * 60_000;

function rootPlugins(home: string) {
  const dir = path.join(home, "plugins");
  let names: string[];
  try {
    names = fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
  return names
    // Hidden files are state (a manifest, an editor's swap file), not plugins.
    .filter((n) => !n.startsWith("."))
    .filter((n) => PLUGIN_EXT.has(path.extname(n)))
    // A plugin's tests are not a plugin. Only a __tests__ directory would be
    // filtered here, so this is defensive: a flat __tests__.js would be a test.
    .filter((n) => !n.startsWith("__tests__"));
}

// OpenCode's Hooks is callbacks plus three object-shaped entries (tool, auth,
// provider). Callbacks run in registration order; every one receives the same
// (input, output) pair OpenCode itself would hand it, because that is the only
// calling convention output mutation works under — threading only the first
// argument through the chain silently drops `output`, which is how
// tool.execute.before hooks lose their `args` and chat.message hooks lose
// their `parts` with no error anywhere. Objects merge with the later plugin
// winning per key. An unknown key is passed through untouched rather than
// dropped — this runs inside someone's session, and silently discarding a hook
// shape this version has never heard of is how a plugin "stops working" with
// no error.
const CALLBACK_HOOKS = new Set([
  "event",
  "tool.execute.before",
  "tool.execute.after",
  "chat.message",
  "chat.params",
  "chat.headers",
  "command.execute.before",
  "shell.env",
  "permission.ask",
  "permission.replied",
  "experimental.chat.messages.transform",
  "experimental.chat.system.transform",
  "experimental.session.compacting",
  "experimental.compaction.autocontinue",
  "experimental.text.complete",
]);
const OBJECT_HOOKS = new Set(["tool", "auth", "provider"]);

// OpenCode accepts two module shapes, and a real plugin directory contains both:
// a bare plugin function (`export const P = async () => ({...})`, the shape the
// docs lead with) and a PluginModule object (`export default { id, server }`,
// which is what the SDK's PluginModule type is and what every plugin written
// against the current SDK exports). Only handling the first one loads a
// directory of working plugins as "exports no plugin function".
//
// A third shape is doppler's own: `export default { id, setup }`, a protocol
// plugin that names no host hook (see src/plugins.ts). It is recognized here so
// one personal root can mix protocol and legacy plugins during migration.
type PluginEntry =
  | { kind: "protocol"; plugin: ProtocolPlugin }
  | { kind: "legacy"; fn: Plugin };

function asPluginEntry(value: unknown): PluginEntry | null {
  if (typeof value === "function") return { kind: "legacy", fn: value as Plugin };
  if (value && typeof value === "object" && typeof (value as { server?: unknown }).server === "function")
    return { kind: "legacy", fn: (value as { server: Plugin }).server };
  if (isProtocolPlugin(value)) return { kind: "protocol", plugin: value };
  return null;
}

function pluginEntries(mod: Record<string, unknown>): Array<[string, PluginEntry]> {
  const out: Array<[string, PluginEntry]> = [];
  const dflt = asPluginEntry(mod.default);
  if (dflt) out.push(["default", dflt]);
  for (const [name, value] of Object.entries(mod)) {
    if (name === "default") continue;
    const entry = asPluginEntry(value);
    if (entry) out.push([name, entry]);
  }
  return out;
}

// The current host has no plugin log channel (a plugin's console output does
// not reach its log). The protocol promises plugins a log, so the adapter
// writes beside the root's other state, rotating by size.
const PLUGIN_LOG_MAX = 512 * 1024;
function appendPluginLog(home: string, level: string, plugin: string, message: string) {
  try {
    const file = path.join(home, "plugins.log");
    try {
      if (fs.statSync(file).size > PLUGIN_LOG_MAX) {
        fs.writeFileSync(file, fs.readFileSync(file, "utf8").slice(-64 * 1024));
      }
    } catch {
      // absent or unreadable: append below creates it
    }
    fs.appendFileSync(file, `${new Date().toISOString()} ${level} ${plugin}: ${message}\n`);
  } catch {
    // logging is not the job
  }
}

// The report `doppler plugin status` already writes doubles as the loader's
// cross-load memory: the stamp says whether the file changed since the last
// load, and `copied` says which URL kind executed it — the pair decides the
// next import (see importTarget). A plugin module is imported once and cached
// for the life of the process, so without this an instance rebuild would
// re-run this loader against the same stale module and the edit would stay
// invisible until a restart.
type PluginReport = {
  home: string;
  plugins: Array<{ name: string; file?: string; ok: boolean; error?: string; stamp?: string; copied?: boolean }>;
  at: string;
};

// Keyed by filename, not entry name: one file can register several entries
// (`label` for its default export, `label:name` for named ones) and they share
// the file's stamp. Keying by entry name would re-import a named-export plugin
// on every load — correct output, but the module state the unchanged path is
// meant to preserve would never survive one.
function lastStamps(home: string): {
  known: Map<string, string>;
  copied: Map<string, boolean>;
  hadReport: boolean;
} {
  try {
    const report = JSON.parse(fs.readFileSync(path.join(home, "plugins.loaded.json"), "utf8")) as PluginReport;
    const known = new Map<string, string>();
    const copied = new Map<string, boolean>();
    for (const p of report.plugins ?? []) {
      if (typeof p.stamp !== "string" || typeof p.file !== "string") continue;
      known.set(p.file, p.stamp);
      // Absent on reports written before this field existed; an old report
      // cannot say which URL kind executed, and "maybe copied" is the safe
      // direction — copying re-reads the file either way, while guessing
      // canonical can serve a poisoned first-load module.
      if (p.copied !== false) copied.set(p.file, true);
    }
    return { known, copied, hadReport: true };
  } catch {
    // No report yet: every file loads fresh, which is exactly what a first
    // load should do.
    return { known: new Map(), copied: new Map(), hadReport: false };
  }
}

// mtimeMs carries sub-millisecond precision on APFS; size rides along so a
// same-tick rewrite of identical length still reads as unchanged only when it
// really is byte-identical — which is precisely when re-importing is pointless.
function pluginStamp(full: string): string {
  try {
    const s = fs.statSync(full);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return "absent";
  }
}

// The directory executed copies live in. Hidden and outside plugins/, so the
// loader's listing, the reload fingerprint and `doppler plugin status` never
// see it — only the filesystem watcher does, and a cache write matches nothing
// in the fingerprint so the tick it causes is a no-op.
function cacheDir(home: string): string {
  return path.join(home, ".loader-cache");
}

// A filesystem path is the one cache key every runtime honors. A `?v=` query
// busts Node's ESM cache and silently serves the stale module under Bun —
// which is what OpenCode's plugin runtime is — so the copy under a
// content-derived name is what makes a reload execute the edited file. The
// query was tried first (it passes the unit tests, which run under Node) and
// failed the live proof: the rebuilt instance re-ran the old code.
//
// Personal plugins are self-contained by construction — node builtins plus
// their own file — so executing a copy is executing the plugin. A plugin with
// relative imports would resolve them against the cache directory instead;
// none exists.
function cachedCopy(home: string, dir: string, file: string, label: string, stamp: string): string | null {
  const safe = `${label}-${stamp.replace(/[^a-zA-Z0-9]+/g, "_")}${path.extname(file)}`;
  const dest = path.join(cacheDir(home), safe);
  try {
    fs.mkdirSync(cacheDir(home), { recursive: true });
    fs.copyFileSync(path.join(dir, file), dest);
    // Read-back before import: the copy is imported milliseconds after it is
    // written, and a runtime that resolves the URL through a stale stat cache
    // reports the just-written file as missing. Reading it through the same
    // filesystem first is the barrier.
    fs.readFileSync(dest);
    return safe;
  } catch {
    // A cache that cannot be written is not a reason to fail the session.
    // Returning null falls back to the canonical URL below.
    return null;
  }
}

function pruneCache(home: string, keep: Set<string>): void {
  let names: string[];
  try {
    names = fs.readdirSync(cacheDir(home));
  } catch {
    return;
  }
  for (const n of names) {
    if (keep.has(n)) continue;
    try {
      fs.unlinkSync(path.join(cacheDir(home), n));
    } catch {
      // Already gone.
    }
  }
}

// Bun caches file: URLs for the life of the process, so the canonical URL
// serves the content of its FIRST import forever — once an edit has executed
// through a copy, any later "unchanged → canonical" choice reverts to the
// first-load module. The report's stamp + copied pair is what steers this:
//   no report          → canonical: fresh process, empty cache, the import
//                        reads the real file and stack traces point at it;
//   stamp changed      → copy: the edited file under a stamp-named path is
//                        the only bust Bun honors;
//   stamp same, copied → copy: same stamp, same filename, a cache hit on the
//                        URL that actually holds this content (state kept);
//   stamp same, not copied → canonical: no edit has ever executed for this
//                        file in this process, so first-import content IS
//                        current, and the cache hit keeps module state.
// Returns the cache filename when one was used, so the caller can prune
// around it.
function importTarget(
  home: string,
  dir: string,
  file: string,
  stamp: string,
  known: Map<string, string>,
  copied: Map<string, boolean>,
  hadReport: boolean,
): { url: string; cached: string | null } {
  const full = path.join(dir, file);
  const label = `${file.replace(/\.[cm]?[jt]s$/, "")}`;
  const canonical = () => ({ url: pathToFileURL(full).href, cached: null as string | null });
  if (!hadReport) return canonical();
  if (known.get(file) !== stamp || copied.get(file) === true) {
    const cached = cachedCopy(home, dir, file, label, stamp);
    if (cached) return { url: pathToFileURL(path.join(cacheDir(home), cached)).href, cached };
    // A cache that cannot be written is not a reason to fail the session.
    return canonical();
  }
  return canonical();
}


// --- protocol translation helpers ------------------------------------------
//
// The bridge owns everything a host version does differently. These map a
// host's raw event or input onto the neutral shapes in src/plugins.ts, so a
// plugin never learns which harness loaded it.

export function toModelRef(value: unknown): ModelRef | undefined {
  if (!value || typeof value !== "object") return undefined;
  const m = value as { providerID?: unknown; modelID?: unknown; id?: unknown };
  const providerID = typeof m.providerID === "string" ? m.providerID : undefined;
  const modelID = typeof m.modelID === "string" ? m.modelID : typeof m.id === "string" ? m.id : undefined;
  return providerID && modelID ? { providerID, modelID } : undefined;
}

// Prompt text only. File-only prompts produce "" and are never stashed: a
// missed watch beats a wrong match, and the two sides disagree on file parts.
function promptText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (!Array.isArray(value)) return "";
  return value
    .filter((p) => p && p.type === "text" && typeof p.text === "string")
    .map((p) => p.text as string)
    .join("\n")
    .trim();
}

type PromptWatch = { sessionID: string; at: number };
const PROMPT_WATCH_TTL_MS = 60_000;
const PROMPT_WATCH_MAX = 100;

// djb2 — short key for a Map, not a security boundary.
function fingerprint(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) >>> 0;
  return `${h.toString(36)}:${text.length}`;
}

function messageRole(m: unknown): unknown {
  return (m as { info?: { role?: unknown }; role?: unknown })?.info?.role ?? (m as { role?: unknown })?.role;
}

function messageText(m: unknown): string {
  const msg = m as { parts?: unknown; content?: unknown };
  return Array.isArray(msg?.parts) ? promptText(msg.parts) : promptText(msg?.content);
}

// OpenCode 1.x's messages transform receives no session id, so its adapter
// correlates the prompt it just saw with the messages about to be sent. The
// text scan starts at the end because tool results are user-role entries and
// the prompt may sit anywhere among them. Returns undefined for a request that
// matches nothing — compaction summarizing, title generation — and the plugin
// sees a context event with no session, which it can ignore.
function watchedSession(messages: readonly unknown[], pending: Map<string, PromptWatch>): string | undefined {
  const scanned = Math.min(messages.length, 12);
  for (let i = messages.length - 1; i >= messages.length - scanned; i--) {
    const m = messages[i];
    if (messageRole(m) !== "user") continue;
    const text = messageText(m);
    if (!text) continue;
    const hit = pending.get(fingerprint(text));
    if (hit) return hit.sessionID;
  }
  return undefined;
}

// A v1 event → the neutral plugin events it carries. Anything without a
// counterpart produces nothing: the plugin protocol has a closed vocabulary,
// and forwarding a host's private event names would leak that host into every
// plugin.
export function toPluginEvents(event: { type?: string; properties?: Record<string, any> }): PluginEvent[] {
  const info = event?.properties?.info as Record<string, any> | undefined;
  switch (event?.type) {
    case "message.updated": {
      if (info?.role !== "assistant" || typeof info?.sessionID !== "string") return [];
      // The v1 host updates an assistant message as it streams; only a finished
      // step is a step.ended, and only its usage describes a completed request.
      if (!info.finish && !info.time?.completed) return [];
      return [
        {
          type: "step.ended",
          sessionID: info.sessionID,
          messageID: typeof info.id === "string" ? info.id : undefined,
          finish: info.finish ?? null,
          tokens: info.tokens,
          cost: info.cost,
          model: toModelRef(info),
          agent: typeof info.agent === "string" ? info.agent : undefined,
          compaction: info.summary === true || info.mode === "compaction" || info.agent === "compaction",
        },
      ];
    }
    case "session.compacted": {
      const sessionID = event.properties?.sessionID;
      if (typeof sessionID !== "string") return [];
      const error = event.properties?.error;
      return error
        ? [{ type: "compaction.failed", sessionID, error: String((error as { message?: unknown })?.message ?? error) }]
        : [{ type: "compaction.ended", sessionID }];
    }
    case "session.idle": {
      const sessionID = event.properties?.sessionID;
      return typeof sessionID === "string" ? [{ type: "session.idle", sessionID }] : [];
    }
    case "session.created": {
      const id = info?.id ?? event.properties?.sessionID;
      if (typeof id !== "string") return [];
      return [
        {
          type: "session.created",
          sessionID: id,
          parentID: (info?.parentID as string | null | undefined) ?? null,
          directory: (info?.directory as string | null | undefined) ?? null,
        },
      ];
    }
    default:
      return [];
  }
}

// The current host's event → the same neutral vocabulary. `meta` carries what
// the host states in another frame: the model/agent a step ran with and
// whether it belongs to a compaction run.
export function toPluginEvent(
  event: { type: string; data?: Record<string, unknown> },
  meta?: LegacyStepMeta,
): PluginEvent | null {
  const data = (event?.data ?? {}) as Record<string, any>;
  switch (event?.type) {
    case "session.step.ended":
      return {
        type: "step.ended",
        sessionID: data.sessionID,
        messageID: data.assistantMessageID,
        finish: data.finish ?? null,
        tokens: data.tokens,
        cost: data.cost,
        model: meta?.model,
        agent: meta?.agent,
        compaction: meta?.compaction,
      };
    case "session.compaction.started":
      return { type: "compaction.started", sessionID: data.sessionID };
    case "session.compaction.ended":
      return { type: "compaction.ended", sessionID: data.sessionID };
    case "session.compaction.failed":
      return {
        type: "compaction.failed",
        sessionID: data.sessionID,
        error: String((data.error as { message?: unknown })?.message ?? data.error ?? "compaction failed"),
      };
    case "session.idle":
      return { type: "session.idle", sessionID: data.sessionID };
    case "session.created":
      return { type: "session.created", sessionID: data.sessionID, parentID: data.parentID ?? null, directory: data.location?.directory ?? null };
    default:
      return null;
  }
}


// Both are per-entry: the mechanism compares them against the package on disk
// and stages a copy when they differ.
const ENGINE_SELF_URL = import.meta.url;
const ENGINE_LOADED_HASH: string | null = engineLoadedHash(ENGINE_SELF_URL);

export const DopplerPluginLoader: Plugin = async (input: PluginInput) => {
  const home = personalRoot();
  // Self-update before anything else: if the package on disk is newer than this
  // module, execute the copy instead. A copy that fails to import falls back to
  // this one, so a broken build cannot take down the session it was meant to
  // refresh.
  const fresh = stageEngineUpdate(home, ENGINE_SELF_URL, "loader.js", ENGINE_LOADED_HASH);
  if (fresh) {
    try {
      const mod = (await import(fresh)) as unknown as { DopplerPluginLoader: Plugin };
      return mod.DopplerPluginLoader(input);
    } catch (err) {
      try {
        await input.client?.app?.log?.({
          body: {
            service: "doppler-plugin-loader",
            level: "warn",
            message: `engine update available but the new build failed to load (${String((err as Error)?.message ?? err)}); staying on the running build`,
          },
        });
      } catch {
        // logging is not the job
      }
    }
  }
  const dir = path.join(home, "plugins");
  const files = rootPlugins(home);
  const { known, copied, hadReport } = lastStamps(home);
  const loaded: Array<{
    name: string;
    file: string;
    ok: boolean;
    error?: string;
    stamp?: string;
    copied?: boolean;
  }> = [];
  const keep = new Set<string>();

  const hooks: Record<string, unknown> = {};
  const chains = new Map<string, Array<(...args: unknown[]) => Promise<unknown>>>();

  const register = (name: string, h: Record<string, unknown> | undefined) => {
    if (!h || typeof h !== "object") return;
    for (const [key, value] of Object.entries(h)) {
      if (OBJECT_HOOKS.has(key)) {
        const target = (hooks[key] ??= {}) as Record<string, unknown>;
        Object.assign(target, value as Record<string, unknown>);
        continue;
      }
      if (typeof value !== "function") continue;
      if (CALLBACK_HOOKS.has(key)) {
        const chain = chains.get(key) ?? [];
        chain.push(value as (...args: unknown[]) => Promise<unknown>);
        chains.set(key, chain);
        continue;
      }
      // Unknown shape: keep it if nothing is there yet, and never overwrite a
      // known chain with an unknown value.
      if (hooks[key] === undefined) hooks[key] = value;
    }
  };

  // Protocol plugins (src/plugins.ts) get one host for the whole load. Its
  // compact action is v1's summarize: the route needs the session id and the
  // model, and its promise already resolves when the summary has finished.
  const host = createPluginHost({
    compact: async ({ sessionID, model }) => {
      if (!model?.providerID || !model.modelID) throw new Error("compact requires a model on a v1 host");
      await (
        input.client as unknown as {
          session: { summarize(req: { path: { id: string }; body: Record<string, unknown> }): Promise<unknown> };
        }
      ).session.summarize({
        path: { id: sessionID },
        body: { providerID: model.providerID, modelID: model.modelID, auto: true },
      });
    },
    log: ({ plugin, level, message }) => reportLog(`[${plugin}] ${message}`, level, input.client),
  });

  for (const file of files) {
    const full = path.join(dir, file);
    const label = `${file.replace(/\.[cm]?[jt]s$/, "")}`;
    // Stamped before the import so the report describes the file that was
    // actually executed even if an edit lands mid-load.
    const stamp = pluginStamp(full);
    try {
      const target = importTarget(home, dir, file, stamp, known, copied, hadReport);
      if (target.cached) keep.add(target.cached);
      let mod: Record<string, unknown>;
      let used = target;
      try {
        mod = (await import(target.url)) as Record<string, unknown>;
      } catch (first) {
        if (!target.cached) throw first;
        // The copy exists on disk but the runtime could not see it — observed
        // once live as an ENOENT for a file that was provably there. One retry
        // through a fresh copy before giving up on the file.
        const retry = importTarget(home, dir, file, `${stamp}#retry`, known, copied, hadReport);
        if (retry.cached) keep.add(retry.cached);
        mod = (await import(retry.url)) as Record<string, unknown>;
        used = retry;
      }
      const ranCopy = !!used.cached;
      const entries = pluginEntries(mod);
      if (!entries.length) {
        loaded.push({ name: label, file, ok: false, error: "exports no plugin function", stamp, copied: ranCopy });
        continue;
      }
      for (const [name, entry] of entries) {
        const entryName = name === "default" ? label : `${label}:${name}`;
        if (entry.kind === "protocol") {
          await entry.plugin.setup(host.api(entry.plugin.id));
          loaded.push({ name: entryName, file, ok: true, stamp, copied: ranCopy });
          continue;
        }
        const result = await entry.fn(input);
        register(entryName, result as Record<string, unknown>);
        loaded.push({ name: entryName, file, ok: true, stamp, copied: ranCopy });
      }
    } catch (err) {
      loaded.push({ name: label, file, ok: false, error: String((err as Error)?.message ?? err), stamp });
    }
  }

  // Copies left behind by earlier edits are pruned once every load has landed:
  // the set names exactly the files this load executed, so a crash between the
  // copy and the report cannot orphan a copy into the next load's decision.
  pruneCache(home, keep);

  // Protocol plugins name capabilities, not v1 hooks. Each registered
  // capability becomes the hook this host actually calls, and the prompt
  // correlation the v1 messages transform lacks is filled in here: the plugin
  // asked for a context with a session, not for the transform's input shape.
  const sessionModel = new Map<string, ModelRef>();
  const sessionAgent = new Map<string, string>();
  const pendingPrompts = new Map<string, PromptWatch>();

  if (host.has("prompt") || host.has("context")) {
    const chain = chains.get("chat.message") ?? [];
    chain.push(async (inputEvent, outputEvent) => {
      const i = (inputEvent ?? {}) as { sessionID?: string; agent?: string; variant?: string; model?: unknown };
      const o = (outputEvent ?? {}) as { parts?: unknown; message?: { content?: unknown } };
      const sessionID = i.sessionID;
      if (!sessionID) return;
      const model = toModelRef(i.model);
      if (model) sessionModel.set(sessionID, model);
      if (typeof i.agent === "string") sessionAgent.set(sessionID, i.agent);
      const text = promptText(o.parts) || promptText(o.message?.content);
      if (text && host.has("context")) {
        const now = Date.now();
        for (const [key, hit] of pendingPrompts) if (now - hit.at > PROMPT_WATCH_TTL_MS) pendingPrompts.delete(key);
        if (pendingPrompts.size >= PROMPT_WATCH_MAX) {
          const oldest = pendingPrompts.keys().next().value;
          if (oldest !== undefined) pendingPrompts.delete(oldest);
        }
        pendingPrompts.set(fingerprint(text), { sessionID, at: now });
      }
      if (!host.has("prompt")) return;
      await host.emitPrompt({ sessionID, text, model, agent: i.agent, variant: i.variant });
    });
    chains.set("chat.message", chain);
  }

  if (host.has("context")) {
    const chain = chains.get("experimental.chat.messages.transform") ?? [];
    chain.push(async (_inputEvent, outputEvent) => {
      const messages = (outputEvent as { messages?: unknown } | undefined)?.messages;
      if (!Array.isArray(messages)) return;
      const sessionID = watchedSession(messages, pendingPrompts);
      await host.emitContext({
        sessionID,
        messages,
        model: sessionID ? sessionModel.get(sessionID) : undefined,
        agent: sessionID ? sessionAgent.get(sessionID) : undefined,
      });
    });
    chains.set("experimental.chat.messages.transform", chain);
  }

  if (host.has("event")) {
    const chain = chains.get("event") ?? [];
    chain.push(async (...args: unknown[]) => {
      const event = (args[0] as { event?: Parameters<typeof toPluginEvents>[0] } | undefined)?.event;
      if (!event) return;
      const info = (event.properties?.info ?? {}) as Record<string, unknown>;
      if (typeof info.sessionID === "string") {
        const model = toModelRef(info);
        if (model) sessionModel.set(info.sessionID, model);
        if (typeof info.agent === "string") sessionAgent.set(info.sessionID, info.agent);
      }
      for (const translated of toPluginEvents(event)) await host.emitEvent(translated);
    });
    chains.set("event", chain);
  }

  // Chain the callbacks after every plugin has registered, so ordering is the
  // filename order rather than the interleaving of import timing. Every hook in
  // the chain receives the same arguments OpenCode passed this wrapper —
  // OpenCode fans its own plugin hooks out as fn(input, output) and reads the
  // mutation back off the shared output object, so a chain that threaded only
  // the first argument would silently drop every output mutation.
  for (const [key, chain] of chains) {
    hooks[key] = async (...args: unknown[]) => {
      for (const fn of chain) {
        await fn(...args);
      }
    };
  }

  // What actually loaded, written where `doppler plugin status` can read it.
  // A plugin that loads and silently does nothing is the failure this whole
  // mechanism exists to make visible, and a config file cannot answer it.
  const report = { home, plugins: loaded, at: new Date().toISOString() };
  try {
    fs.writeFileSync(path.join(home, "plugins.loaded.json"), `${JSON.stringify(report, null, 2)}\n`);
  } catch {
    // An unwritable root is not a reason to fail the session.
  }

  try {
    for (const p of loaded) {
      if (p.ok) input.client?.app?.log?.({
        body: { service: "doppler-plugin-loader", level: "debug", message: `loaded ${p.name}` },
      });
      else
        input.client?.app?.log?.({
          body: { service: "doppler-plugin-loader", level: "warn", message: `skipped ${p.name}: ${p.error}` },
        });
    }
  } catch {
    // logging is not the job
  }

  return hooks as never;
};

export default DopplerPluginLoader;

// The host registration: the same discovery, registered on the domains that
// own each operation.
export interface LoaderCtx {
  location: { directory: string; project?: { id: string; directory: string; canonical: string } | null };
  skill: { transform(cb: (editor: { add(skill: unknown): void }) => void): Promise<unknown> };
  session: {
    hook(name: string, cb: (event: never) => void | Promise<void>): Promise<unknown>;
    switchAgent(input: { sessionID: string; agent: string }): Promise<unknown>;
    switchModel(input: { sessionID: string; model: { providerID: string; id: string } }): Promise<unknown>;
    prompt(input: { sessionID: string; text: string }): Promise<unknown>;
    compact(input: { sessionID: string }): Promise<unknown>;
    move(input: { sessionID: string; directory: string }): Promise<unknown>;
  };
  tool: { hook(name: string, cb: (event: never) => void | Promise<void>): Promise<unknown> };
  permission: { hook(name: string, cb: (event: never) => void | Promise<void>): Promise<unknown> };
  shell: { hook(name: string, cb: (event: never) => void | Promise<void>): Promise<unknown> };
  event: { subscribe(options?: { types?: string[]; signal?: AbortSignal }): AsyncIterable<{ type: string; data?: Record<string, unknown> }> };
}

// Legacy hook names this registration serves; anything else (including the
// object-shaped tool/auth/provider maps) is reported as unsupported.
const LEGACY_HOOKS = new Set([
  "event",
  "tool.execute.before",
  "tool.execute.after",
  "chat.message",
  "chat.params",
  "chat.headers",
  "shell.env",
  "permission.ask",
  "experimental.chat.messages.transform",
  "experimental.chat.system.transform",
]);

// A host event → the legacy event shapes personal plugins read. A host type
// with no legacy counterpart passes through untranslated, so a legacy
// plugin's own type check never matches — the legacy host's "unknown event"
// behavior.
//
// `meta` carries what the legacy message carried on the message itself but the
// host states only elsewhere: the model and agent a step ran with (from
// session.step.started / session.model.selected), and whether the step belongs
// to a compaction run (from session.compaction.started). A legacy plugin gates
// on providerID/modelID and skips compaction messages by mode/summary/agent;
// without this it either never fires or re-summarizes the summary.
export interface LegacyStepMeta {
  model?: ModelRef;
  agent?: string;
  compaction?: boolean;
}

export function toLegacyEvent(
  event: { type: string; data?: Record<string, unknown> },
  meta?: LegacyStepMeta,
): Array<{
  type: string;
  properties: Record<string, unknown>;
}> {
  const data = (event?.data ?? {}) as Record<string, any>;
  switch (event?.type) {
    case "session.step.ended":
      return [
        {
          type: "message.updated",
          properties: {
            info: {
              id: data.assistantMessageID,
              sessionID: data.sessionID,
              role: "assistant",
              finish: data.finish ?? null,
              tokens: data.tokens ?? null,
              cost: data.cost,
              ...(meta?.model?.providerID ? { providerID: meta.model.providerID } : {}),
              ...(meta?.model?.modelID ? { modelID: meta.model.modelID } : {}),
              ...(meta?.agent ? { agent: meta.agent } : {}),
              ...(meta?.compaction ? { mode: "compaction" } : {}),
            },
          },
        },
      ];
    case "session.compaction.ended":
      return [{ type: "session.compacted", properties: { sessionID: data.sessionID } }];
    case "session.compaction.failed":
      return [{ type: "session.compacted", properties: { sessionID: data.sessionID, error: data.error } }];

    case "session.message.content.updated": {
      const parts = (Array.isArray(data.content) ? data.content : Array.isArray(data.parts) ? data.parts : []);
      return parts
        .filter((p) => p?.type === "text" && typeof p.text === "string")
        .map((p) => ({
          type: "message.part.updated",
          properties: { part: { type: "text", messageID: data.messageID, sessionID: data.sessionID, text: p.text } },
        }));
    }
    case "session.created":
      return [
        {
          type: "session.created",
          properties: {
            info: {
              id: data.sessionID,
              directory: data.location?.directory ?? null,
              parentID: data.parentID ?? null,
            },
          },
        },
      ];
    case "session.idle":
      return [{ type: "session.idle", properties: { sessionID: data.sessionID } }];
    default:
      return [{ type: event?.type, properties: { ...data } }];
  }
}

// The legacy client surface personal plugins call, standing on the host's
// domain methods. What the context does not carry degrades to a no-op or a
// throw — never invented. Exposed for the loader's own tests.
//
// `host.awaitCompaction` keeps the legacy summarize contract: v1 summarize
// resolved when the summary was done, so a caller held its in-flight flag for
// the whole run. The host's compact() resolves at admission instead; without
// the wait a caller would clear its flag while the compaction was still
// running and fire a second one.
export function legacyClient(
  ctx: LoaderCtx,
  host: { awaitCompaction?(sessionID: string): Promise<void> } = {},
) {
  return {
    app: { log: async () => {} },
    tui: { showToast: async () => {} },
    session: {
      // v1 takes { path: { id }, body: { providerID, modelID, auto } }. The body
      // selected the model that writes the summary; the v2 host compacts with
      // the session's own model, so only the id is used.
      summarize: async (req: { path?: { id?: string } }) => {
        const sessionID = req?.path?.id;
        if (!sessionID) throw new Error("summarize requires path.id");
        await ctx.session.compact({ sessionID });
        if (host.awaitCompaction) await host.awaitCompaction(sessionID);
        return { data: true };
      },
      promptAsync: async (req: { path?: { id?: string }; body?: { parts?: Array<{ type: string; text?: string }>; agent?: string; model?: { providerID?: string; modelID?: string; id?: string } } }) => {
        const sessionID = req?.path?.id;
        if (!sessionID) throw new Error("promptAsync requires path.id");
        if (req.body?.agent) await ctx.session.switchAgent({ sessionID, agent: req.body.agent });
        if (req.body?.model)
          await ctx.session.switchModel({
            sessionID,
            model: { providerID: req.body.model.providerID ?? "", id: req.body.model.id ?? req.body.model.modelID ?? "" },
          });
        const text = (req.body?.parts ?? [])
          .filter((p) => p?.type === "text" && typeof p.text === "string")
          .map((p) => p.text as string)
          .join("\n");
        return ctx.session.prompt({ sessionID, text });
      },
    },
    _client: {
      post: async (req: { url?: string; body?: { sessionID?: string; destination?: { directory?: string } } }) => {
        if (req?.url === "/experimental/control-plane/move-session") {
          await ctx.session.move({ sessionID: req.body?.sessionID ?? "", directory: req.body?.destination?.directory ?? "" });
          return { response: { status: 200 }, data: {} };
        }
        throw new Error(`doppler loader: no transport for ${req?.url ?? "unknown url"}`);
      },
    },
  };
}

// The record `doppler plugin status` reads, plus `unsupported`.
type LoaderReport = {
  home: string;
  plugins: Array<{ name: string; file: string; ok: boolean; error?: string; stamp?: string; copied?: boolean; unsupported?: string[] }>;
  at: string;
};

// Load the personal root's plugins and register their hooks on the host's
// domains; discovery, stamping, caching and reporting are the legacy loader's
// machinery unchanged.
export async function setupLoader(ctx: LoaderCtx): Promise<() => void> {
  const home = personalRoot();
  const dir = path.join(home, "plugins");
  const files = rootPlugins(home);
  const { known, copied, hadReport } = lastStamps(home);
  const loaded: LoaderReport["plugins"] = [];
  const keep = new Set<string>();

  const chains = new Map<string, Array<(...args: unknown[]) => Promise<unknown>>>();
  const unsupported = new Map<string, Set<string>>(); // entry label → hook names

  const register = (label: string, h: Record<string, unknown> | undefined) => {
    if (!h || typeof h !== "object") return;
    for (const [key, value] of Object.entries(h)) {
      if (typeof value !== "function") continue;
      if (LEGACY_HOOKS.has(key)) {
        const chain = chains.get(key) ?? [];
        chain.push(value as (...args: unknown[]) => Promise<unknown>);
        chains.set(key, chain);
        continue;
      }
      const set = unsupported.get(label) ?? new Set<string>();
      set.add(key);
      unsupported.set(label, set);
    }
  };

  // What a legacy message carried on itself but the host states in other
  // events: the model/agent a session runs with (session.step.started,
  // session.model.selected, the prompt hook) and whether a compaction run is
  // active (session.compaction.started/.ended). A legacy plugin gates on
  // providerID/modelID and skips compaction messages by mode/agent.
  const sessionModel = new Map<string, ModelRef>();
  const sessionAgent = new Map<string, string>();
  const compacting = new Set<string>();

  // v1 summarize resolved when the summary was finished. The host's compact()
  // resolves at admission, so summarize waits here for the compaction lifecycle
  // to settle (5 min, the point the v1 client's own fetch gave up).
  const waiting = new Map<string, (error?: Error) => void>();
  const awaitCompaction = (sessionID: string) =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        waiting.delete(sessionID);
        resolve();
      }, COMPACTION_WAIT_MS);
      // A settled compaction is the only thing this timer waits for; it must
      // not keep a short-lived process alive for five minutes.
      timer.unref?.();
      waiting.set(sessionID, (error?: Error) => {
        clearTimeout(timer);
        waiting.delete(sessionID);
        if (error) reject(error);
        else resolve();
      });
    });

  const input = {
    client: legacyClient(ctx, { awaitCompaction }),
    directory: ctx.location?.directory,
    project: ctx.location?.project,
  } as unknown as Parameters<typeof DopplerPluginLoader>[0];

  // Protocol plugins (src/plugins.ts). The host compacts at admission, so the
  // action holds the promise until the lifecycle settles — the protocol's
  // contract, and the v1 summarize contract before it.
  const host = createPluginHost({
    compact: async ({ sessionID }) => {
      // The waiter exists before the request: the host may announce the
      // compaction lifecycle before this call returns, and an event that
      // arrived first would never meet its waiter.
      const settled = awaitCompaction(sessionID);
      try {
        await ctx.session.compact({ sessionID });
      } catch (err) {
        waiting.get(sessionID)?.(err as Error);
      }
      await settled;
    },
    log: ({ plugin, level, message }) => {
      reportLog(`[${plugin}] ${message}`, level);
      appendPluginLog(home, level, plugin, message);
    },
  });

  for (const file of files) {
    const full = path.join(dir, file);
    const label = `${file.replace(/\.[cm]?[jt]s$/, "")}`;
    const stamp = pluginStamp(full);
    try {
      const target = importTarget(home, dir, file, stamp, known, copied, hadReport);
      if (target.cached) keep.add(target.cached);
      let mod: Record<string, unknown>;
      let used = target;
      try {
        mod = (await import(target.url)) as Record<string, unknown>;
      } catch (first) {
        if (!target.cached) throw first;
        const retry = importTarget(home, dir, file, `${stamp}#retry`, known, copied, hadReport);
        if (retry.cached) keep.add(retry.cached);
        mod = (await import(retry.url)) as Record<string, unknown>;
        used = retry;
      }
      const ranCopy = !!used.cached;
      const entries = pluginEntries(mod);
      if (!entries.length) {
        loaded.push({ name: label, file, ok: false, error: "exports no plugin function", stamp, copied: ranCopy });
        continue;
      }
      for (const [name, entry] of entries) {
        const entryName = name === "default" ? label : `${label}:${name}`;
        if (entry.kind === "protocol") {
          await entry.plugin.setup(host.api(entry.plugin.id));
          loaded.push({ name: entryName, file, ok: true, stamp, copied: ranCopy });
          continue;
        }
        const result = await entry.fn(input);
        register(entryName, result as Record<string, unknown>);
        const reported: LoaderReport["plugins"][number] = {
          name: entryName,
          file,
          ok: true,
          stamp,
          copied: ranCopy,
        };
        const uns = unsupported.get(reported.name);
        if (uns?.size) reported.unsupported = [...uns];
        loaded.push(reported);
      }
    } catch (err) {
      loaded.push({ name: label, file, ok: false, error: String((err as Error)?.message ?? err), stamp });
    }
  }

  pruneCache(home, keep);

  // The chain runs in filename order, and every link sees the same arguments
  // so output mutations survive.
  const runChain = async (key: string, ...args: unknown[]) => {
    for (const fn of chains.get(key) ?? []) await fn(...args);
  };

  // The report lands before any registration: a hook that throws there must
  // not take the record of what loaded down with it.
  const report: LoaderReport = { home, plugins: loaded, at: new Date().toISOString() };
  try {
    fs.writeFileSync(path.join(home, "plugins.loaded.json"), `${JSON.stringify(report, null, 2)}\n`);
  } catch {
    // An unwritable root is not a reason to fail the session.
  }

  let stopped = false;
  const controller = new AbortController();

  // The host stream carries no user-message content (assistant only); the
  // prompt hook below synthesizes it. It is also the only source of the model,
  // agent and compaction lifecycle the legacy event shape embeds, so it runs
  // whenever any hook is registered — legacy or protocol.
  if (chains.size > 0 || host.size > 0) {
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          if (stopped) break;
          const data = (event?.data ?? {}) as Record<string, any>;
          const sessionID = typeof data?.sessionID === "string" ? data.sessionID : undefined;
          const model = data?.model as { providerID?: string; id?: string; modelID?: string } | undefined;
          if (sessionID && model) {
            const modelID = model.modelID ?? model.id;
            if (model.providerID && modelID) sessionModel.set(sessionID, { providerID: model.providerID, modelID });
          }
          if (sessionID && typeof data?.agent === "string") sessionAgent.set(sessionID, data.agent);
          if (sessionID && event.type === "session.compaction.started") compacting.add(sessionID);
          if (sessionID && (event.type === "session.compaction.ended" || event.type === "session.compaction.failed")) {
            compacting.delete(sessionID);
            waiting.get(sessionID)?.(
              event.type === "session.compaction.failed"
                ? new Error(String(data?.error?.message ?? data?.error ?? "compaction failed"))
                : undefined,
            );
          }
          const meta: LegacyStepMeta = {
            model: sessionID ? sessionModel.get(sessionID) : undefined,
            agent: sessionID ? sessionAgent.get(sessionID) : undefined,
            compaction: sessionID ? compacting.has(sessionID) : undefined,
          };
          for (const translated of toLegacyEvent(event, meta)) {
            await runChain("event", { event: translated });
          }
          if (host.has("event")) {
            const pluginEvent = toPluginEvent(event, meta);
            if (pluginEvent) {
              // A protocol handler runs inside the stream that also carries
              // compaction settles; one throwing plugin must not close it and
              // strand a compact() caller.
              try {
                await host.emitEvent(pluginEvent);
              } catch (err) {
                reportLog(`plugin event handler failed (${String((err as Error)?.message ?? err)})`, "warn");
              }
            }
          }
        }
      } catch {
        // subscription closed
      }
    })();
  }

  // The prompt hook feeds the event chain the user-message pair legacy
  // plugins track; the id is synthetic — only a correlation key. The model is
  // normalized to v1's { providerID, modelID }: the host's ref is
  // { providerID, id }.
  if (chains.has("chat.message")) {
    let userSeq = 0;
    await ctx.session.hook("prompt", async (event: any) => {
      const sessionID = event?.sessionID as string | undefined;
      const promptModel = event?.model as { providerID?: string; id?: string; modelID?: string } | undefined;
      if (sessionID && promptModel) {
        const modelID = promptModel.modelID ?? promptModel.id;
        if (promptModel.providerID && modelID) sessionModel.set(sessionID, { providerID: promptModel.providerID, modelID });
      }
      if (sessionID && typeof event?.agent === "string") sessionAgent.set(sessionID, event.agent);
      const parts = [{ type: "text", text: event?.prompt?.text ?? "" }];
      await runChain(
        "chat.message",
        {
          sessionID,
          agent: event?.agent ?? (sessionID ? sessionAgent.get(sessionID) : undefined),
          model: sessionID ? sessionModel.get(sessionID) : undefined,
          variant: event?.variant,
        },
        { parts },
      );
      const userID = `usr_${++userSeq}`;
      await runChain("event", { event: { type: "message.updated", properties: { info: { id: userID, role: "user", sessionID } } } });
      if (parts[0].text)
        await runChain("event", { event: { type: "message.part.updated", properties: { part: { type: "text", messageID: userID, text: parts[0].text } } } });
    });
  }

  // Protocol capabilities become the host hooks that carry them. The prompt
  // hook learns the session's model/agent even when only a context handler is
  // registered: a context event names no model of its own.
  if (host.has("prompt") || host.has("context")) {
    await ctx.session.hook("prompt", async (event: any) => {
      const sessionID = event?.sessionID as string | undefined;
      if (!sessionID) return;
      const model = toModelRef(event?.model);
      if (model) sessionModel.set(sessionID, model);
      if (typeof event?.agent === "string") sessionAgent.set(sessionID, event.agent);
      if (!host.has("prompt")) return;
      await host.emitPrompt({
        sessionID,
        text: typeof event?.prompt?.text === "string" ? event.prompt.text : "",
        agent: event?.agent ?? sessionAgent.get(sessionID),
        model: model ?? sessionModel.get(sessionID),
        variant: event?.variant,
      });
    });
  }

  // output.args aliases the event's input object: a mutation reaches the
  // caller the way it did under legacy hosts, and a throw still stops the call.
  if (chains.has("tool.execute.before"))
    await ctx.tool.hook("execute.before", async (event: any) => {
      await runChain("tool.execute.before", { tool: event?.tool, sessionID: event?.sessionID }, { args: event?.input });
    });
  if (chains.has("tool.execute.after"))
    await ctx.tool.hook("execute.after", async (event: any) => {
      await runChain(
        "tool.execute.after",
        { tool: event?.tool, sessionID: event?.sessionID },
        { result: event?.result, error: event?.error },
      );
    });

  // Shapes pass through in the host form; a legacy-shape matcher sees nothing
  // rather than something wrong.
  if (chains.has("chat.params"))
    await ctx.session.hook("context", async (event: any) => {
      await runChain("chat.params", { sessionID: event?.sessionID, agent: event?.agent, model: event?.model }, { params: event?.options, headers: {} });
    });
  if (chains.has("experimental.chat.messages.transform"))
    await ctx.session.hook("context", async (event: any) => {
      await runChain("experimental.chat.messages.transform", { sessionID: event?.sessionID, agent: event?.agent, model: event?.model }, { messages: event?.messages });
    });
  if (chains.has("experimental.chat.system.transform"))
    await ctx.session.hook("context", async (event: any) => {
      await runChain("experimental.chat.system.transform", {}, { system: event?.system });
    });

  if (host.has("context")) {
    await ctx.session.hook("context", async (event: any) => {
      const sessionID = typeof event?.sessionID === "string" ? event.sessionID : undefined;
      await host.emitContext({
        sessionID,
        messages: Array.isArray(event?.messages) ? event.messages : [],
        agent: event?.agent ?? (sessionID ? sessionAgent.get(sessionID) : undefined),
        model: toModelRef(event?.model) ?? (sessionID ? sessionModel.get(sessionID) : undefined),
      });
    });
  }

  if (chains.has("chat.headers"))
    await ctx.session.hook("model.request", async (event: any) => {
      await runChain("chat.headers", { sessionID: event?.sessionID, model: event?.model, kind: event?.kind }, { headers: event?.headers });
    });

  if (chains.has("permission.ask"))
    await ctx.permission.hook("evaluate", async (event: any) => {
      await runChain(
        "permission.ask",
        { sessionID: event?.sessionID, action: event?.action, resource: event?.resources?.[0] },
        { permission: event?.effect },
      );
    });

  if (chains.has("shell.env"))
    await ctx.shell.hook("create.before", async (event: any) => {
      await runChain("shell.env", { cwd: event?.cwd, command: event?.command }, { env: event?.env });
    });

  return () => {
    stopped = true;
    controller.abort();
    host.dispose();
  };
}