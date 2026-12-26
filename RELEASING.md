# Releasing `@rikaidev/yomi`

Publishing is automated and **gated** — you cannot ship a version whose
`package.json`, `src/version.ts`, and git tag disagree, nor one that fails
`tsc` or the test suite. That is by design: the point is to never discover a
missed edit *after* the package is public.

## Cut a release

Releasing is one command. `scripts/release.mjs` is the single owner for the
release artifacts: version bump, git tag, GitHub Release, npm tarball wait,
Homebrew tap formula, and local `brew upgrade`.

```bash
npm run release -- patch    # or: minor | major
```

From a clean, synced `main` it:

1. runs `npm version <bump>` — the `version` lifecycle script runs
   `scripts/sync-version.mjs`, so `src/version.ts`, `Info.plist` and
   `Cargo.toml` cannot drift from `package.json`;
2. pushes the commit and tag (`git push --follow-tags`);
3. creates the GitHub Release for that tag with notes generated
   deterministically by `scripts/release-notes.mjs` (grouped Features / Fixes
   / Performance / Refactoring / Internal); do NOT hand-write notes or use
   `--generate-notes`;
4. waits for the published npm tarball, failing fast if
   `.github/workflows/publish.yml` fails;
5. downloads the tarball, computes its sha256, rewrites `Formula/yomi.rb`
   (url + sha256) in the Homebrew tap checkout, commits only that formula,
   pushes the tap, and verifies the remote branch head;
6. runs `brew upgrade yomi` and verifies the installed binary reports the
   released version.

If npm already published but the tap or local brew step failed, resume with:

```bash
npm run release -- --sync-tap <version>
```

Never hand-edit `Formula/yomi.rb` or run separate `curl` / `shasum` / `sed`
steps; this is enforced by rule `release-owner` (see
`.agents/rules/release.md`). Preview release notes for any tag with
`node scripts/release-notes.mjs <tag>`; pass `--headline "<one sentence>"` to
prepend a single lead line above the sections when a release warrants one.

## What the publish workflow verifies before `npm publish`

- **tag == version** — the release tag must equal `package.json`'s version,
  so a Release created against the wrong tag never ships under the wrong number;
- **tests pass** — `bun test`, which includes the `src/version.ts` ↔
  `package.json` drift guard (`src/version.test.ts`);
- **build emits** — `tsc` compiles *and writes* `dist/`, which is what the
  tarball ships;
- **the tarball actually starts in both protocol eras** — `npm pack`, install
  it into a clean project, then use the stable MCP v2 client to pin a
  stateless `2026-07-28` connection and separately complete a legacy
  `initialize` connection. Both probes list all 51 tools and call
  `get_scope_policy`; the modern probe also audits the connection-independent
  MCP Apps tool metadata and UI resource. A fourth probe drives the
  2026-07-28 multi-round-trip `login` flow — it answers the pre-flight
  elicitation with "the second-device setting is off" and asserts the server
  returns the enabling steps instead of starting a login. Every probe runs
  with `YOMI_DATA_DIR` redirected AND `YOMI_NO_KEYCHAIN=1`: the macOS Keychain
  is machine-global, so without the second one the probes would run against
  the real LINE session on the machine and `login` could act on a live
  account (`scripts/smoke-mcp.mjs`).

Any mismatch fails the workflow and **nothing is published**. Publishing itself
is credential-free via npm OIDC Trusted Publishing (no token), with a provenance
attestation attached automatically.

## Why the handshake gate exists

Releases 0.1.0–0.1.2 all built cleanly, passed their tests, and **could not
start at all**. `files` shipped TypeScript sources, so every install died on

```
ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING
```

because Node refuses to strip types for files under `node_modules`. Nobody
noticed for three releases: the package was only ever run from a repo checkout
(where that rule does not apply), and CI smoke-tested `--help` — the one command
that prints a literal string without importing any application code.

**A green build says nothing about whether the published artifact runs.** The
only check that means anything is installing the tarball the way a user does and
starting it. That is what `install-smoke.yml` and the publish gate now do, on
Linux, macOS and Windows.

## Local safety net

`prepublishOnly` runs `npm run build`, so `dist/` is always freshly emitted
before anything is packed or published.
