// The update command's CLI behaviour on a fake machine. The registry is the
// source of truth for releases, so the cases are the ones that must degrade
// gracefully when it is unreachable, empty, or lacks a pin — the engine stays
// exactly as it is, the command exits 0, and the registration the rest of the
// machine depends on is untouched — plus the two that must NOT degrade: a
// newer stable installs through `npm install -g <pkg>@<version>`, and an
// up-to-date engine installs nothing.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const DOPPLER = path.join(ROOT, "bin", "doppler.mjs");
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).name;
const INSTALLED = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
const { stringElements, topLevelValueSpan } = await import(path.join(ROOT, "bin", "jsonc.mjs"));
import { fileURLToPath } from "node:url";

// A fake machine: its own HOME and config, an opencode stub that answers an
// empty plugin list (the same answer the installer tests rely on), and a PATH
// narrowed to node plus whatever the case adds.
function machine() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "doppler-update-"));
  const cfgDir = path.join(home, ".config", "opencode");
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, "opencode.json"), '{ "$schema": "https://opencode.ai/config.json" }\n');
  const stub = path.join(home, "opencode-stub");
  fs.writeFileSync(stub, "#!/bin/sh\nconsole.log('{\"plugin\": []}')\n");
  fs.chmodSync(stub, 0o755);
  const binDir = path.join(home, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(binDir, "node"));
  return { home, cfgDir, stub, path: binDir };
}

// The update check shells out to `npm view`; a case installs its own npm
// ahead of any real one. Without a stub the PATH has no npm at all, which is
// the same failure shape as a broken install.
function npmStub(m, script) {
  const p = path.join(m.path, "npm");
  fs.writeFileSync(p, `#!/bin/sh\n${script}\n`);
  fs.chmodSync(p, 0o755);
}

function run(m, args, env = {}) {
  return spawnSync(process.execPath, [DOPPLER, ...args], {
    encoding: "utf8",
    // XDG pinned to the machine: doppler resolves the config dir XDG-first,
    // so a leaked XDG_CONFIG_HOME would write the real user config while
    // registeredEntries reads the machine's. ...env stays last so a test can
    // override it.
    env: { ...process.env, HOME: m.home, OPENCODE_BIN: m.stub, DOPPLER_HOME: path.join(m.home, ".doppler"), PATH: m.path, XDG_CONFIG_HOME: path.join(m.home, ".config"), ...env },
  });
}

function registeredEntries(m) {
  const cfg = fs.readFileSync(path.join(m.cfgDir, "opencode.json"), "utf8");
  const span = topLevelValueSpan(cfg, "plugin");
  return span ? stringElements(cfg, span) : [];
}

test("an unreachable registry degrades to a note, exit 0, registration intact", () => {
  const m = machine();
  npmStub(m, "exit 1");
  const r = run(m, ["update"]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /couldn't check for engine updates/);
  assert.match(r.stdout, /engine stays at/);
  assert.equal(registeredEntries(m).length, 0, "update never manufactures a registration — install owns that");
});

test("a version the registry does not carry is reported, not installed", () => {
  const m = machine();
  npmStub(m, 'case "$2" in *@2099.1.1) exit 1 ;; esac\nexit 0');
  const r = run(m, ["update", "2099.1.1"]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /release 2099\.1\.1 is not on the registry/);
  assert.match(r.stdout, /Engine stays at/);
});

test("an empty registry listing is reported, not installed", () => {
  const m = machine();
  npmStub(m, 'echo "[]"');
  const r = run(m, ["update"]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /no releases found for .* on the registry/);
  assert.match(r.stdout, /engine stays at/);
});

test("a newer stable installs through npm, by name and version", () => {
  const m = machine();
  npmStub(
    m,
    [
      'if [ "$1" = "view" ]; then echo \'["2099.1.1"]\'; exit 0; fi',
      'if [ "$1" = "install" ]; then printf "%s\\n" "$@" > "$HOME/npm-install-args"; exit 0; fi',
      "exit 1",
    ].join("\n"),
  );
  const r = run(m, ["update"]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /installing engine .* → 2099\.1\.1/);
  assert.match(r.stdout, /engine updated: .* → 2099\.1\.1/);
  const args = fs.readFileSync(path.join(m.home, "npm-install-args"), "utf8");
  assert.match(args, /^install$/m);
  assert.match(args, /^-g$/m);
  assert.ok(args.includes(`${PKG}@2099.1.1`), `install spec missing from:\n${args}`);
});

test("the installed version is up to date — nothing installs", () => {
  const m = machine();
  npmStub(m, `echo '["${INSTALLED}"]'`);
  const r = run(m, ["update"]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /engine up to date/);
  assert.equal(fs.existsSync(path.join(m.home, "npm-install-args")), false, "no install for an up-to-date engine");
});

test("a malformed pin is refused without touching the engine", () => {
  const m = machine();
  const r = run(m, ["update", "not-a-tag"]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /is not a release tag/);
});
