# Releasing

CalVer, one tag per release, and a note per release. The tag is the contract —
`npm install -g --install-links=true github:igorjpimenta/doppler-harness#<tag>`
resolves to it — so the version has to be decided before the tag is cut, not
after.

## Version

`YYYY.M.D` in `package.json`, carrying **the UTC date the tag is pushed**. CI
enforces it — the publish job refuses a tag whose date is not today's UTC date,
because a release cut after 00:00 UTC must not ship yesterday's date. The date
is the reader's signal for when a version appeared; backdating makes the
releases page claim versions appeared on the day you got round to cutting them.
So the bump, the merge, and the tag happen on one day: a PR that took three
weeks is released under the day it was released, not the day it landed.

`YYYY.M.D` is a stable release and the only one the versionless install ever
serves. A second release on the same day appends `-beta.N`: `2026.10.16-beta.1`.
It is a pre-release — marked `--prerelease` on GitHub and published off the
`latest` dist-tag — and exists for same-day rebuilds only; a fix that ships
tomorrow gets tomorrow's date, because a version is a date plus a tiebreaker,
not an ordering.

The suffix says `beta` rather than a bare `-N` because the version string has to
carry its own meaning: a rebuild that reached a real machine and broke does not
belong beside the stable of the same day in a `git ls-remote` listing or an
`npm view`, where nobody reads a flag. Semver also reads a suffix as a prerelease
and files it *below* its base, which is why the bare form showed up on the tag
page as if it were the older release; naming the lane removes the ambiguity
instead of relying on the UI to resolve it.

A `-beta.N` that turns out sound becomes a plain `YYYY.M.D` on the day it is
promoted: the tag has to carry the day it is cut (see above), so a promotion
gets its own date rather than the beta's — and the tag that carried the beta
keeps its place in history for anyone who pinned it.

## Two packages

One repo, two npm packages, one engine:

- **`@igorjpimenta/doppler-harness`** (repo root) — the core: `src/`, the CLI,
  the installer, the policy examples. Tag: `YYYY.M.D[-beta.N]`, as below.
- **`@igorjpimenta/doppler-opencode`** (`plugins/opencode/doppler/`) — the host
  bridge: the entry, the loader, the engine self-update. Tag:
  `doppler-opencode-YYYY.M.D[-beta.N]`; `publish.yml` branches on that prefix.
  Every adapter release is marked `--prerelease` on GitHub whatever its version
  carries: the versionless install resolves through GitHub's `latest` marker,
  and only core releases carry the alias tarball.

Both packages carry the same date, and every release is cut as
`YYYY.M.D-beta.N` — betas only until a version is promoted, never a bare
date. The adapter declares a semver range on the core, so **release the
core first**: the adapter job runs `npm install` against that range and
cannot resolve a version that is not on the registry yet. Bump that range
to the core's new version in the same release — a caret range over a
prerelease only admits prereleases of the same `X.Y.Z` tuple, so
`^2026.11.4-beta.1` resolves `2026.11.4-beta.1` and never
`2026.11.6-beta.1` (the stale pick is also the deprecated one). A core change that affects
the bridge moves both versions — they share the date, and the adapter's range
pins the pairing. The adapter's build needs no install (its source imports the
core by monorepo-relative path and the rewrite step runs after `tsc`); the
install exists for npm's packaging scripts and for the declared dependency.

One-time, per package: npmjs.com → package → Access → Trusted Publisher →
repository `igorjpimenta/doppler-harness`, workflow `publish.yml` — the same
OIDC setup as the core, registered for `@igorjpimenta/doppler-opencode` as
well. There is no token to store.

Two properties of that entry, both learned the hard way: a freshly created
(or deleted-and-recreated) entry can take hours before the registry's token
exchange starts accepting it — dispatches in that window fail with
`OIDC token exchange error - package not found`, visible only at verbose log,
which is why the workflow publishes `--loglevel silly` (npm/cli #9923) — and
the entry must complete its first successful publish within 2 days of
creation or it expires in a state that cannot be edited; delete it and create
a new one.

Both lines release the same way — push the tag. `publish.yml` triggers on a
pushed bare `<semver>` tag (core) or `doppler-opencode-<semver>` tag (bridge),
and the matching job validates, tests, publishes, and creates the GitHub
release. There is no dispatch and no backfill.

## Tag names and npm versions are not the same names

A tag is the contract for `github:…#<tag>` and for a release's asset URLs, so a
tag is never renamed. The npm version is chosen independently — it has to be a
name the registry has never seen. Those two rules collide exactly once, when a
`-N` tag is republished under the `-beta.N` spelling: the registry forbids
reusing a version it has ever held, including one that was unpublished, so the
number can never go back.

The npm versions are the installable record. GitHub carries the stable releases.

Check a name against both before publishing: `npm view <pkg> time` lists
tombstones that `npm view <pkg> versions` omits, and a tombstone is what makes
`npm publish` answer *Cannot publish over previously published version*.

## Order of operations

1. Merge the PR. `main` receives code only this way.
2. Open a release PR from `main`: bump `package.json`, update the version pins in
   `README.md` and `install.sh`, commit as `chore(release): <version> — <summary>`,
   and merge it like any other PR. `main` receives every change, including the
   bump, only through a PR — never a direct push. The version's date is the day
   this happens — the workflow refuses a tag dated any other day (see Version).
3. Tag the release commit — `git tag <version> -m "<version> — <summary>"` —
   and push the tag. The push is the release: it triggers
   `.github/workflows/publish.yml`, and the matching job validates the tag
   (release pattern, `package.json` match, no zero-padded components, today's
   UTC date), runs the test suite, publishes to npm, and creates the GitHub
   release with the tag as its title and the npm link as its notes.

   For a `-beta.N` the release is marked `--prerelease`: it renders the amber
   badge and keeps GitHub's `latest` marker on the newest stable, which is the
   same answer npm's dist-tag gives, so `releases/latest/download/…` and
   `npm i -g` cannot disagree about what "latest" means.
4. Two-package release: push the core tag first, wait for its publish job to go
   green, then push the adapter tag — the adapter declares a real range on the
   core, and a consumer installing it must be able to resolve that range.
5. Land the notes. CI creates the release with a placeholder title and notes;
   edit them into the Title and Notes below. To have the real ones there from
   the start, create the release yourself right after pushing the tag —
   `gh release create <version> --verify-tag --title "<version> — <summary>"
   --notes-file …` — CI's step is idempotent and keeps a release that already
   exists. The core job's test suite usually wins that race, so editing
   afterwards is the normal path.
6. On the core line, CI attaches the tarballs itself: `npm pack` runs in the job
   and both assets upload — the version-named one and the versionless alias.

   **Not optional.** The version-named asset is the flag-free, git-free install,
   and it is also what an install test has to exercise, since that is what the
   flag-free reader gets. The alias asset is what makes the versionless
   `releases/latest/download/igorjpimenta-doppler-harness.tgz` URL work — GitHub
   resolves that URL against the asset NAME, so an alias-less release silently
   keeps serving the previous release's tarball, and `doppler update` would then
   offer a stale engine as the newest one. A release without the alias is
   invisible to every default install. This is also why an adapter release must
   never take GitHub's `latest` marker: it carries no alias, so it is always
   marked `--prerelease`.

   The git-URL install needs `--install-links=true` to work at all: npm defaults
   `install-links` to `false`, so a global install from a git URL leaves a
   package directory that is a symlink into npm's temporary cache pointing at a
   clone npm has already deleted — `doppler` then vanishes from `PATH`. It is
   npm's own default, unchanged across npm 8 through 11, and nothing in the
   package can set it (npm/cli#6984).

7. What that job then does on npm. It exchanges the run's OIDC id-token for a
   short-lived publish token through the trusted-publisher entry, so no machine
   ever holds npm credentials. This is what makes
   `npm install -g @igorjpimenta/doppler-harness` mean "the newest release"
   with no version in the command — npm's `latest` dist-tag is the registry's
   answer to the question the alias asset answers on GitHub, and it is native
   rather than maintained by hand. A version already on the registry cannot be
   replaced, so a broken publish is fixed by cutting the next release, never by
   re-publishing this one.

   The dist-tag follows the version's role, not the calendar: a plain dated
   release publishes to `latest`, and a `-beta.N` publishes under `--tag beta`,
   so `@latest` keeps pointing at the newest *stable* release. That mirrors
   what `doppler update` already refuses to do on its own — it will not
   install a rebuild over its base automatically — and it keeps semver's "a
   suffix is a prerelease" reading from demoting the whole day to a beta.
   No beta moves `latest`, in either package: until the first stable exists,
   `latest` simply holds the last version that held it.

Test counts used to close the re-release notes. They were dropped: a consumer
cannot act on them, and the number rots the moment someone skips a test.

## Title

```
<version> — <summary>
```

Lower case, no trailing full stop, a full sentence where it reads like one.
`2026.10.11 — live refresh, so a policy edit needs no restart`.

The commit subject already carries the same string. Keep them identical — the
commit is what `git log` shows and the release is what the releases page shows,
and a reader should not have to translate between them.

## Notes

Four sections, in this order. Drop a section only when it is genuinely empty —
an absent section reads as "nothing to say here", which is different from "not
applicable".

### What changed

The behaviour, in the reader's terms. One line per thing they would notice.

### Why

The mechanism, and enough of the evidence that they can check it. Measurements
with their conditions: *"measured against a real server: 104–254ms"*, not
*"fast"*. If a claim is measured, say what it was measured against.

### How to upgrade

```
npm install -g --install-links=true github:igorjpimenta/doppler-harness#<version>
doppler install opencode
```

Plus whatever the release actually requires of them — here, that one restart
loads the bridge and nothing after it needs one. A release note that omits this
leaves the reader guessing whether they have to restart.

### What it costs

The price to the reader, in their terms: what stops working, what is forgotten,
what is slower than before. This is the section people read after they have
already upgraded, and the one a changelog almost never has. If a release is free,
say so in one line rather than leaving it out.

## Publishing

Do not install-test from the git URL to check a release works. It builds a
different artifact from the one a flag-free reader gets, and omitting the flag
leaves a dangling link, so a test that appears to pass tells you nothing about
the published package. Install the asset the release carries.

Publish at the moment the tag ships. Backfilling releases afterwards makes the
releases page claim a dozen versions appeared on the day you got round to
writing them up, and a same-day re-release becomes indistinguishable from a
six-week-old one — which is the whole signal the version carries.