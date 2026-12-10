# doppler-harness

**One config root for every coding agent you use.** Keep your skills, agents,
hooks, and permission policy in one place (`~/.doppler`) and connect a harness
to it with a single CLI command. Native mechanisms only: no symlinks, no
copies to keep in sync.

OpenCode is the first supported harness. The design is not OpenCode-specific —
the policy engine knows nothing about any harness — so adding the next one means
writing a bridge, not a second implementation.

## Quick start

Requirements: macOS or Linux, Node 18+, `git`, and OpenCode installed.

```bash
npm install -g @igorjpimenta/doppler-harness
npm install -g @igorjpimenta/doppler-opencode@beta
doppler install opencode
```

The second package is the host bridge (the entry, the loader, the engine). The
CLI resolves it like any dependency and names it if it is missing — so a
half-install says what to run instead of registering nothing.

No version in the core command: npm's `latest` dist-tag is the newest stable,
and no beta moves it. The bridge has no stable yet, so its lines name `@beta`
explicitly — that tag holds the newest bridge beta. To pin, add a version —
`npm install -g @igorjpimenta/doppler-harness@<version>` — or install
straight from the source, which needs no registry at all.

To install from the source instead, use the git ref:

```bash
npm install -g --install-links=true github:igorjpimenta/doppler-harness#<version>
npm install -g @igorjpimenta/doppler-opencode@beta
doppler install opencode
```

`--install-links=true` is required, not decoration. npm defaults `install-links`
to `false`, and a global install from a git URL then leaves the package as a
symlink into npm's own temporary cache pointing at a clone npm has already
deleted: `doppler` never lands on `PATH` and the registered entry names a path
that cannot resolve. Nothing in the package can set it — it is npm's own default,
and the behaviour is unchanged across npm 8 through 11
([npm/cli#6984](https://github.com/npm/cli/issues/6984),
[#4148](https://github.com/npm/cli/issues/4148),
[#3692](https://github.com/npm/cli/issues/3692)) — so the flag belongs in the
command. Setting it once instead also works: `npm config set install-links true`.

`<version>` is substituted when a release is cut — a version only changes on the
release that is for it, never in an ordinary change — so the current one is the
tag on the [releases page](https://github.com/igorjpimenta/doppler-harness/releases).

If `doppler` is missing from `PATH` after an install, this is why — and `doppler
doctor` names the cause, but only from a clone or checkout, because a dangling
install means the binary cannot run and the clone is the only way back to a
`doctor` you can run.

Restart OpenCode once — that loads the bridge — then write your first hook.
Nothing is enforced until you do. After that first load you never restart it
again to change anything: edit a hook and it applies to the next tool call, edit
a policy, agent or skill and it applies at the session's next idle moment.

`install.sh` does the same thing as a plain clone:

```bash
curl -fsSL https://raw.githubusercontent.com/igorjpimenta/doppler-harness/main/install.sh | bash -s -- opencode
```

or clone by hand and call the script directly:

```bash
git clone https://github.com/igorjpimenta/doppler-harness ~/.doppler
node ~/.doppler/bin/doppler.mjs install opencode
```

**If something has gone quiet, run `doppler doctor`.** It checks each place
where "installed" and "working" can disagree — the bridge, the registration, and
whether OpenCode actually loaded it — and says which one is broken. A hook that
crashes, a policy that will not parse and a path that no longer exists are all
silent at runtime; doctor is where they are not.

## The CLI

```
doppler install opencode      # scaffold the personal root, register the bridge, verify
doppler update                # engine: latest release (or a pinned <tag>); root: pull, under a clone install
doppler update --force        # install even when the decision says no (checkouts, same-base rebuilds)
doppler reload                # ask a running OpenCode to re-read the personal root now
doppler doctor                # check that it is actually working
doppler uninstall opencode    # remove the bridge entry; your files stay
doppler version               # the version you installed
doppler                       # usage
```

Installed with npm the command is `doppler`. Installed by cloning, it is
`node ~/.doppler/bin/doppler.mjs` — the same program.

`install` is idempotent: re-running it refreshes the engine and the config entry
and never touches what you have written. It also repairs a registration left
pointing at an older location.

`install` and `uninstall` take `opencode` and nothing else — asking for a
harness that is not wired tells you so rather than printing usage and exiting.

If the OpenCode CLI is not on your `PATH`, Doppler looks in `~/.opencode/bin`;
otherwise point at it:

```bash
export OPENCODE_BIN=/path/to/opencode
```

Automatic live refresh can be turned off with `DOPPLER_RELOAD=off`, which leaves
`doppler reload` working; `doctor` reports which way it is set.

## What you get

- **Skills** — every `skills/` directory in your root is registered through
  OpenCode's own `skills.paths`, scanned in place for `**/SKILL.md`. No copy, no
  re-install when you edit one.
- **Agents** — `~/.doppler/agents/*.md`, injected as `doppler-<name>` subagents.
  Namespaced so a personal agent can never shadow a built-in (`build`, `plan`,
  `explore`, `general`) or collide with your own agents in
  `~/.config/opencode/agent/`.
- **Instructions** — a root `AGENTS.md` becomes standing instructions in every
  OpenCode session, registered through the config's own `instructions` field and
  read in place — as a fallback. Your own global instructions
  (`$XDG_CONFIG_HOME/opencode/AGENTS.md` or the default-home equivalent)
  outrank it: while that file exists, the root's stays dormant, so there are
  never two standing instructions with no visible precedence.
- **Hooks** — *yours to write.* The bridge runs every `.mjs` in your root's
  `hooks/` on every tool call, so editing one applies to the very next tool
  call. Two examples ship: `policy/hook.example.mjs` is the protocol in
  miniature, and `policy/secrets-guard.example.mjs` is a sensitive-path
  guardrail — worth having, because `allowlist.json` sets
  `external_directory: allow`, which without one is an agent's unsupervised
  reach over your machine. Copy either into `hooks/` and rename it; nothing is
  enforced until you have one. See [Writing a hook](#writing-a-hook).
- **Permissions** — your `policy/allowlist.json` is compiled into OpenCode's own
  permission engine, so asks are real OpenCode prompts with the harness's own UI,
  not a hook pretending to be one, and a change to the file is recompiled without
  a restart. Patterns are globs and are passed through verbatim, so a rule cannot
  be silently mistranslated into something that no longer matches. Three tiers —
  `allow`, `ask`, `deny` — are emitted in that order, and the engine takes the
  last matching rule, so on an overlap the deny wins, then the ask. A `deny` is
  the engine's own and holds even in auto-approve mode, where a hook deny would
  not fire.
- **Your OpenCode stays yours** — its private `agent/`, `skill/`, `command/`
  directories and everything else in your config keep working exactly as before.
  Doppler only ever *adds* to the config, and only ever appends a permission
  rule or a plugin entry; it never rewrites a value you set. Editing your
  `opencode.jsonc` comments is safe — the installer splices text rather than
  re-serialising the file.

## How it fits together

```
~/.doppler/                       everything here is yours
  hooks/*.mjs                     the policy, one file per rule
  hooks/<name>.ask.json           what that hook may ask about, if anything
  policy/allowlist.json           permission rules, as data
  policy/guard-rules.json         extra rules, if a hook reads them
  policy/source-allowlist.json    trusted sources
  agents/*.md   skills/<n>/SKILL.md   AGENTS.md
  opencode.json                   generated: where the root is
  .reload                         generated: bumped by `doppler reload`

package root — @igorjpimenta/doppler-harness (the core)
  src/                            the engine: paths, report, policy, agents, skills, plugins
  bin/doppler.mjs                 the CLI and installer
  scripts/                        build helpers + the dev self-link
  policy/*.example.*              formats and worked examples, seeded on first run

plugins/opencode/doppler — @igorjpimenta/doppler-opencode (the host bridge)
  doppler.ts                      the entry: default export (setup + legacy server), internals
  setup.ts                        the entry body: domain injections, enforcement wiring
  refresh.ts                      legacy live-refresh watcher (v1 hosts only)
  loader.ts                       composes ~/.doppler/plugins/*.mjs
  engine-update.ts                self-update: one unit, dependency carried with the copy
```

**Entry points.** The bridge's default export is `setup()`, and the host reads it
as a directory entry under the config's top-level `plugins` array: the package's
own `exports` resolve to `index.js`, which re-exports the built bridge in `dist/`.
OpenCode 1.x stays as legacy compatibility until that support window closes: it
takes an absolute `file://` URL under the singular `plugin` key instead, never
calls `setup`, and reads `server()` — the legacy export — which a current host
never calls. Both shapes return the same behavior in the shape their host expects.

**Plugins are harness-neutral.** A file in `~/.doppler/plugins/` may export
`{ id, setup(api) }`: doppler's own protocol (`src/plugins.ts`). The plugin asks
for capabilities — `session.onContext`, `session.onPrompt`, `events.subscribe`,
`session.compact`, `log` — and never names a host hook. Each bridge maps those
onto its harness and version, and fills what the host leaves out: OpenCode 1.x's
messages transform carries no session id, so that adapter correlates the prompt
it just saw; the current host speaks `session.step.ended`, so that adapter
normalizes a step. A plugin written once runs on every harness that ships an
adapter, and a harness upgrade changes the adapter rather than every plugin.
The older host-shaped exports (`server`, a bare function) keep working, so one
root can mix protocol and legacy plugins during a move.

The package ships no content. `install` creates the directories, seeds the
policy *formats*, and registers the bridge; everything else is yours to write.
That is one rule with a reason: a policy you did not choose is not a policy, and
one that is silently overwritten on update is not yours either.

**The engine has no copy.** The registration points at the bridge where the
package is installed, and the personal root holds only your files. Uninstall the
package and the engine goes with it — there is no second copy left behind to keep
enforcing.

That does mean the registration sits in a directory npm owns, which npm may
repoint on any reinstall. When that happens the entry names a path with nothing
at it, and `doppler doctor` says so: `registered path resolves` fails, and a
warning flags that the entry is inside `node_modules`. One `doppler install
opencode` points it back at the package. An engine file left in your root by an
older install is removed the next time you install or update.

**Nothing is enforced until you write a hook.** A fresh install registers the
bridge, which delivers your skills, agents and permission rules, and warns once
that no hooks exist. That is the expected first run, not a broken one.

## Writing a hook

Copy `policy/hook.example.mjs` into `~/.doppler/hooks/`, rename it to whatever
you like, and edit. Every `.mjs` in that directory runs on every tool call, in
filename order, and each decides for itself whether it has an opinion.

```
in    {"session_id":"…","tool":"bash","args":{"command":"…"}}
out   {"decision":"deny"|"ask","reason":"…"}    (no output = no opinion)
```

`tool` and `args` are OpenCode's vocabulary — `bash`, `read`, `webfetch`, and
camel-case arg keys like `command` and `filePath`.

**Two tiers.** `deny` is for anything with a better alternative, and it is
final. `ask` is for judgment calls you should make. A pre-tool hook cannot
prompt, so the bridge reports an `ask` as a block whose message names a
`# bypass:` marker — honour it in your hook or that message is a lie, and the
model will retry a command that can never run.

**Exit 0 always**, including on internal errors. A hook that crashes has no
opinion, and that is what stops one bug from wedging every tool call in every
session. A non-zero exit is indistinguishable from a hook that is not installed.

Both properties are load-bearing enough that the bridge reports at startup
whether it found any hooks at all.

### Getting a prompt instead of a block

`ask` from a hook is a block, because a pre-tool hook runs *after* the harness has
settled the call's permission — it can no longer raise one. That leaves the model
as the messenger, and a model that never relays the question just retries a
command that can never run.

So a hook can declare what it asks about, beside it:

```jsonc
// ~/.doppler/hooks/deploy.ask.json
{ "ask": ["*npm publish*", "*terraform apply*"] }
```

Those patterns are compiled into OpenCode's own permission engine, where they
become real prompts with the harness's own UI — raised *before* your hook runs,
and invisible to the model. Your hook still runs afterwards and still denies;
the declaration only moves the question from the block back to you.

Two rules, both of which `doctor` enforces:

- **Answer `deny` for a declared pattern.** A hook that declares patterns *and*
  answers `ask` for them preempts the prompt it just asked for.
- **Declare only what you really ask about.** Every declared pattern is
  prompted, so the cost of declaring too much is you being interrupted.

Patterns here are globs, matched by OpenCode itself — the same shape as
`allowlist.json`, and passed through verbatim.

## FAQ

**Does it need a restart?** Once, for the first install — OpenCode loads the
plugin list at startup. After that, no. A hook body is exec'd on every tool call,
so an edit applies immediately. Everything else the bridge delivers — your
permission policy, agents, skills and standing instructions — OpenCode reads once
and snapshots, so the bridge watches the personal root and asks OpenCode to
rebuild the session's config when that changes. Measured end to end at roughly
**a fifth of a second** after you stop typing.

It does that at the next idle moment, so a turn in flight is never interrupted.
The watch is only the trigger: the bridge still compares what is on disk against
what the session actually loaded, because a filesystem event can be coalesced
away entirely and a policy that reads as applied while the session enforces the
previous version is the one failure nobody can see.

Each rebuild restarts the session's LSP and MCP servers and forgets the "always
allow" answers you gave in it, which is the price of not restarting. OpenCode
takes a few seconds to bring the instance back up after a dispose, so an edit
made in the instant after one waits for that. Set `DOPPLER_RELOAD=off` to turn
automatic reloading off — `doctor` reports which way it is set — and
`doppler reload` still works, as does touching `~/.doppler/.reload`.

The one thing that used to need a restart was a change to doppler's own code:
Bun caches a plugin module for the life of the process, so a new bridge behind
the same path was not picked up until the harness restarted. The bridge now
replaces itself — it notices that the installed package is newer than the code
it is running and executes the new build from a copy, at the next idle moment,
exactly like everything else. The copy is the whole unit (bridge and loader
together) so a mixed pair can never run, and if the new build fails to load the
running one keeps serving and says so.

So does `doppler update` need a restart? No: a running harness picks the new
build up at its next idle moment. A first install still needs one, because
OpenCode loads the plugin list at startup.

**How do I change the policy?** Edit `~/.doppler/policy/allowlist.json` for
permission rules, or add a `.mjs` to `~/.doppler/hooks/` for anything else. Both
are seeded from the package's `policy/*.example.*` formats on first install and
are yours from then on.

**Why is a judgment call reported as a block rather than a prompt?** OpenCode's
plugin API cannot raise a permission prompt from a pre-tool hook — only allow or
block. So your hook's `ask` becomes a block whose message names the bypass, and
enforcing that bypass is your hook's job. The data-driven `ask` rules in
`allowlist.json` are unaffected: those compile into OpenCode's own permission
engine and prompt you for real.

**What does `uninstall` do?** Removes Doppler's entries from your config — the
directory entry under `plugins` and, as legacy compatibility, the
`file://` entries under `plugin` — and tells you what it left alone. Your
`hooks/` and `policy/` directories are your files and are not touched; delete
`~/.doppler` to remove everything.

**Is anything sent anywhere?** No. Nothing leaves the machine. The bridge makes
exactly one network call, to OpenCode's own server on loopback, to ask it to
reload its config — the credentials are the ones OpenCode already gave the
plugin, and nothing is sent anywhere else.

## Development

Source of truth is a dev checkout; `~/.doppler` is installed from it and is
copied — never edit there. Conventions: Angular commits with scopes; CalVer
`YYYY.M.D` in `package.json`, with a `-N` suffix for a same-day re-release;
`main` receives code only via PRs. `RELEASING.md` has the release procedure and
the note shape.

```
npm test           # 96 tests: the splicer, agent parsing, bridge, installer
npm run typecheck
npm run build      # required before packing — dist/ is gitignored
npm run test:live  # opt-in: the reload idle gate, against a real turn
```

`npm run test:live` needs a model your account can actually serve
(`DOPPLER_LIVE_MODEL=provider/model` pins one), because holding the gate means
racing a real turn — `npm test` cannot do that. It exits 77 when the turn never
happened and 1 only when the gate misbehaved, so a provider outage is not
mistaken for a regression.

The bridge is TypeScript and is the only file typed against
`@opencode-ai/plugin`. What ships is its build output: `npm run build` erases the
types into `dist/doppler.js`, and that file is what both registration shapes
load — the directory entry through `index.js`, the legacy `file://` URL
naming it directly. Two runtimes
load plugins — the TUI's Bun and the desktop app's server, which is Node — and
Node refuses to strip types for a file under `node_modules`, so the source cannot
be what loads. `erasableSyntaxOnly` keeps the build a pure type-erasure: the
`.js` is the same logic Bun was producing at load time, just ahead of time.
`npm run prepare` builds on every install path, so a git or registry install
never sees a stale `dist/`.

The installer and the config splicer are JavaScript, and that is not a
preference. Node refuses to strip types for files under `node_modules`, so a
TypeScript entry point cannot be `npm install`ed at all — the documented install
  path would fail on every machine. The bridge escapes this only because OpenCode
  transpiles it with Bun, which has no such restriction, and it is never handed to
  Node.

### Testing a local change

Run it from the checkout, without touching the global install:

```bash
node bin/doppler.mjs doctor          # the checkout's own copy
```

`DOPPLER_HOME` moves where the *root* is scaffolded, but `install` still edits
your real `~/.config/opencode` registration to point at it — so a throwaway
install leaves your live harness pointed at a scratch directory. `doctor` and
`uninstall` are safe under `DOPPLER_HOME`; `install` is not. To get a real
test install, use a throwaway `HOME` instead:

```bash
DOPPLER_HOME=/tmp/scratch node bin/doppler.mjs install opencode
HOME=/tmp/scratch-home node bin/doppler.mjs install opencode   # isolated
rm -rf /tmp/scratch /tmp/scratch-home
```

The `cli` line `doctor` prints is how you tell which copy you are running.
There is exactly one — it is whichever `doppler` you invoked, not every copy on
the machine. From a checkout it names the branch:

```
ok    cli — ~/dev/doppler-harness on main — <version>
```

From a global install it names the path, and carries no branch, because it is
not a checkout:

```
ok    cli — /opt/homebrew/lib/node_modules/@igorjpimenta/doppler-harness — <version>
```

A branch name there means unreleased code.

If you want the global `doppler` to track your edits instead of a tag, link it:

```bash
npm link            # in the checkout — `doppler` now runs your working copy
```

The trade is that `doppler version` then reports whatever branch is checked out,
including branches that were never released, and `doctor` cannot tell you that
`install` came from a released tag. Re-pin with
`npm install -g --install-links=true github:igorjpimenta/doppler-harness#<tag>`
when you are done.

#### Testing an unreleased build as a real install

`npm link` puts your working copy on the `PATH`, so anything the checkout does
becomes live immediately — including a `git checkout`. When you want the build to
behave like a released install, pack it instead:

```bash
npm pack                                    # writes a .tgz of the current tree
npm install -g ./igorjpimenta-doppler-harness-<version>.tgz
doppler install opencode
```

A tarball install and a registry install are the same thing on disk: a real
directory under `node_modules`, no symlink anywhere. So this is the closest you
get to the shipped artifact without publishing, and it is how to test anything
that depends on where the engine lives rather than on what is in it.

Never test a release by installing from the git URL instead. On npm 11 that
leaves a dangling link and the command never appears on `PATH`, so the test
passes against a binary nobody will have.

Two consequences worth naming before you start:

- **The registration points into `node_modules`,** so `doctor` will warn
  `registered path is inside node_modules`. That is the bridge registered from
  the package, and npm is free to repoint that directory on any reinstall; if it
  goes missing, `doppler install opencode` puts it back.
- **Give the tarball a version you can tell apart from the release.** A build
  tagged the same as the published one is indistinguishable at runtime —
  `doppler version` reports the same string either way. Bump `version` in
  `package.json` before packing, and use a suffix npm's semver accepts
  (`<version>-4`); a build metadata tag like `<version>-3+local` fails this
  package's own version-shape test.

Run `npm test` before packing, not after: the tarball is what you install, so a
failure there is the one you would ship.

To go back to the release:

```bash
npm install -g --install-links=true "github:igorjpimenta/doppler-harness#<tag>"
doppler install opencode
```
