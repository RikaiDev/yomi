# Release flow: one script owns every artifact

Always on. Cutting a release and syncing the Homebrew tap is one outcome.

## Run

```bash
npm run release -- <patch|minor|major>
```

To resume after npm has already published (tap push failed, local brew not
upgraded yet): `npm run release -- --sync-tap <version>`.

## What the single entrypoint owns

`scripts/release.mjs` performs, in order:

1. `npm version <bump>` (runs `scripts/sync-version.mjs` for version.ts/desktop).
2. `git push --follow-tags`.
3. Creates the GitHub Release with notes from `scripts/release-notes.mjs`,
   which triggers `.github/workflows/publish.yml`.
4. Waits for the published npm tarball and fails immediately if the publish
   workflow fails.
5. Downloads that exact tarball, computes its sha256, rewrites
   `Formula/yomi.rb` (url + sha256) in the Homebrew tap checkout, commits only
   that formula, pushes, and verifies the remote branch head.
6. Runs `brew upgrade yomi` and verifies the installed binary reports the
   released version.

## Do not

- Do not hand-edit `Formula/yomi.rb` or the tap repo for a Yomi release.
- Do not run separate `npm view` / `curl` + `shasum` / `sed` steps by hand.
- Do not add a second formula writer in a script, hook, or workflow.

The previous flow stopped at `gh release create`; 0.7.31 shipped to npm while
the tap stayed at 0.7.30, and the old global release harness targeted a
homebrew-core path and a `version` field the tap formula never had.

## Enforcement

- `scripts/guards/check-one-owner.mjs` rule `release-owner` rejects another
  script/hook/workflow that mutates `Formula/yomi.rb` or derives the npm
  tarball independently. Proven by the guard test.
- `scripts/release.test.mjs` proves formula rewrite on the real formula shape,
  rejection of malformed/legacy formula layouts, end-to-end tap commit+push
  in a temporary git remote, and idempotent re-runs.
