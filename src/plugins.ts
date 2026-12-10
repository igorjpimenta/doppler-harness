// plugins.ts — the personal-plugin protocol: what a plugin may ask a harness
// for, in doppler's own vocabulary, and the host that carries those asks to
// whichever harness loaded it.
//
// A plugin is data plus a setup function. It never imports a host SDK and
// never names a host hook: `session.onPrompt` means "tell me when a prompt is
// sent", whether the host spells that chat.message (OpenCode 1.x) or a prompt
// domain hook (the current host). A bridge owns the translation, so the same
// file runs under every harness that ships an adapter, and a harness upgrade
// changes the adapter instead of every plugin.
//
// Capabilities are deliberately few. A new one is added here, with a test and
// both adapters, only when a real plugin needs it: an unimplemented verb is a
// promise the next harness cannot keep.

export type LogLevel = "debug" | "info" | "warn" | "error";

// The one model identity every host agrees on. OpenCode 1.x says
// { providerID, modelID }; the current host says { providerID, id } — the
// adapter normalizes before it reaches a plugin.
export type ModelRef = { providerID: string; modelID: string };

export type PromptEvent = {
  sessionID: string;
  text: string;
  agent?: string;
  model?: ModelRef;
  variant?: string;
};

// `sessionID` is absent when the host cannot attribute the request. OpenCode
// 1.x's messages transform receives no session, so its adapter correlates the
// prompt it just saw; a request that matches nothing is passed through without
// an id rather than dropped, and the plugin decides.
export type ContextEvent = {
  sessionID?: string;
  messages: readonly unknown[];
  agent?: string;
  model?: ModelRef;
};

// The provider's own count for the request a step answered. `cache.read` is
// part of the live context even though it is not fresh input.
export type TokenUsage = {
  input?: number;
  output?: number;
  reasoning?: number;
  cache?: { read?: number; write?: number };
};

// `compaction` marks the step a compaction run produced: its usage reports the
// pre-summary size, so a plugin measuring growth must skip it.
export type StepEndedEvent = {
  type: "step.ended";
  sessionID: string;
  messageID?: string;
  finish?: string | null;
  tokens?: TokenUsage;
  cost?: number;
  model?: ModelRef;
  agent?: string;
  compaction?: boolean;
};

// A closed vocabulary: adapters translate what they understand and drop the
// rest. An unknown host event is not forwarded as an unknown plugin event —
// that would leak one harness's names into every plugin.
export type PluginEvent =
  | StepEndedEvent
  | { type: "compaction.started"; sessionID: string }
  | { type: "compaction.ended"; sessionID: string }
  | { type: "compaction.failed"; sessionID: string; error?: string }
  | { type: "session.idle"; sessionID: string }
  | { type: "session.created"; sessionID: string; parentID?: string | null; directory?: string | null };

export type CompactInput = {
  sessionID: string;
  // The model to write the summary with, when the plugin knows it. A v1 host
  // needs it for the summarize route; a current host compacts with the
  // session's own model and ignores it.
  model?: ModelRef;
};

export type Handler<T> = (event: T) => void | Promise<void>;

export type PluginApi = {
  readonly id: string;
  log(level: LogLevel, message: string): void;
  events: {
    subscribe(handler: Handler<PluginEvent>): () => void;
  };
  session: {
    onPrompt(handler: Handler<PromptEvent>): void;
    onContext(handler: Handler<ContextEvent>): void;
    // Resolves when the compaction settles: ended, failed (rejects), or gave
    // up. Not at admission — a caller that clears its in-flight guard when
    // this resolves must not race the run it started.
    compact(input: CompactInput): Promise<void>;
  };
};

export type ProtocolPlugin = {
  id: string;
  setup(api: PluginApi): void | Promise<void>;
};

// The host side of the protocol. An adapter supplies the actions it can
// perform and drives the emit methods from its own hooks.
export type PluginActions = {
  compact(input: CompactInput): Promise<void>;
  log?(input: { plugin: string; level: LogLevel; message: string }): void;
};

export type PluginCapability = "prompt" | "context" | "event";

export type PluginHost = {
  api(pluginID: string): PluginApi;
  emitPrompt(event: PromptEvent): Promise<void>;
  emitContext(event: ContextEvent): Promise<void>;
  emitEvent(event: PluginEvent): Promise<void>;
  has(capability: PluginCapability): boolean;
  // Handlers registered across every capability. An adapter uses this to know
  // whether it needs to subscribe to a host stream at all.
  readonly size: number;
  dispose(): void;
};

export function isProtocolPlugin(value: unknown): value is ProtocolPlugin {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { id?: unknown }).id === "string" &&
    typeof (value as { setup?: unknown }).setup === "function"
  );
}

export function createPluginHost(actions: PluginActions): PluginHost {
  const prompts: Handler<PromptEvent>[] = [];
  const contexts: Handler<ContextEvent>[] = [];
  const events: Handler<PluginEvent>[] = [];
  let disposed = false;

  const run = async <T>(handlers: Handler<T>[], event: T): Promise<void> => {
    // Sequential on purpose: two plugins watching the same prompt see it in
    // load order, and a slow one does not race the next.
    for (const handler of handlers) {
      if (disposed) return;
      await handler(event);
    }
  };

  const api = (pluginID: string): PluginApi => ({
    id: pluginID,
    log(level, message) {
      actions.log?.({ plugin: pluginID, level, message });
    },
    events: {
      subscribe(handler) {
        if (disposed) return () => {};
        events.push(handler);
        return () => {
          const at = events.indexOf(handler);
          if (at >= 0) events.splice(at, 1);
        };
      },
    },
    session: {
      onPrompt(handler) {
        if (!disposed) prompts.push(handler);
      },
      onContext(handler) {
        if (!disposed) contexts.push(handler);
      },
      compact(input) {
        if (disposed) return Promise.reject(new Error("plugin host disposed"));
        return actions.compact(input);
      },
    },
  });

  return {
    api,
    emitPrompt: (event) => run(prompts, event),
    emitContext: (event) => run(contexts, event),
    emitEvent: (event) => run(events, event),
    has: (capability) =>
      capability === "prompt" ? prompts.length > 0 : capability === "context" ? contexts.length > 0 : events.length > 0,
    get size() {
      return prompts.length + contexts.length + events.length;
    },
    dispose() {
      disposed = true;
      prompts.length = 0;
      contexts.length = 0;
      events.length = 0;
    },
  };
}
