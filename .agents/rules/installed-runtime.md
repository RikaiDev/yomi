# Installed runtime: brew or npm -g, never a workaround

Always on. Any Yomi process this repository's work runs, verifies, or keeps
alive comes from an installed package, never from a checkout, npx cache, or
hand-edited prefix.

## Allowed runtime paths

- Homebrew: `$(brew --prefix)/bin/yomi` (for example
  `/opt/homebrew/bin/yomi`), whose module tree is under
  `$(brew --prefix)/Cellar/yomi/<version>/libexec`.
- Global npm/bun: `$(npm prefix -g)/bin/yomi` or `$(bun pm bin -g)/yomi`,
  whose module tree is under the global `node_modules/@rikaidev/yomi`.
- A Windows install under `%APPDATA%\\npm\\node_modules\\@rikaidev/yomi`, if
  that is the only install.

## Do not

- Do not start, restart, or verify the daemon from
  `~/.npm/_npx/<hash>/node_modules/@rikaidev/yomi`, from the repo checkout
  (`node run.mjs`, `node dist/...`, `bun src/...`), or from a temp copy.
  `npx @rikaidev/yomi` is only a client-configured launch of a short-lived
  stdio server; it is not how the daemon or a release verification runs.
- Do not hand-edit, copy into, or symlink the Homebrew Cellar or the global
  `node_modules/@rikaidev/yomi`. Do not globally install the local checkout
  directory or use `npm link`; the pre-commit hook already blocks those
  local-install commands.
- Do not point a LaunchAgent/systemd unit at any of the paths above.
- Inside this repo checkout, `node_modules/.bin/yomi` is a second, stale copy of
  the package and shadows the installed `yomi` on PATH (Homebrew warns about
  it). Invoke the installed binary by absolute path, for example
  `$(brew --prefix)/bin/yomi`, or run from outside the checkout.

## How to run and verify

1. Commit the change.
2. Release with `npm run release -- <patch|minor|major>`; it publishes, syncs
   the tap, runs `brew upgrade yomi`, and checks that the installed binary
   reports the released version. For an npm-global machine use
   `npm install -g @rikaidev/yomi@<version>` instead.
3. Run the installed `yomi`: `yomi --version` must print the released
   version, and `yomi daemon status` / the daemon's `/health` confirms the new
   process. Restart a supervised daemon with the supervisor
   (`launchctl kickstart -k gui/$(id -u)/dev.rikaidev.yomi-daemon`) or the
   installed `yomi daemon restart`.
4. `bun test`, `npm run typecheck`, `npm run lint`, and
   `npm run guard:one-owner` still run against the checkout: they test source,
   not a runtime.

If the change is not released yet, say it is not installed and unverified in
the installed runtime; do not substitute a workaround run.

## Why this rule exists

On 2026-12-26 the daemon (pid 1787) was started from
`~/.npm/_npx/ff749a891d446c30/node_modules/@rikaidev/yomi`. While it ran, an
npm update replaced that cache directory and deleted its `dist/`; the
embedding worker then failed 60 times with
`embed.batch_failed: Embedding process exited (1)` (`MODULE_NOT_FOUND` for
`dist/search/embedding-child.js`). The same machine's brew install was also
left on 0.7.32 while the tap had 0.7.34. An installed path is replaced only by
its package manager's install step, not underneath a running process, and a
single installed version is what `yomi --version` certifies.

## Enforcement

- `guard:installed-runtime` in `scripts/guards/check-one-owner.mjs` rejects
  README/script/workflow/hook lines that run the daemon or release verification
  through npx, the npx cache, or a checkout build directory. It failed on the
  README's real `npx @rikaidev/yomi daemon` lines before this rule; proven by
  `scripts/guards/check-one-owner.test.mjs`.
- An operator typing a workaround in a shell is not machine-checked; verify
  `yomi --version` and the daemon's `distPath` when reporting a runtime fix.
