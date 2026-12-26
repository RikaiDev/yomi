# AGENTS.md — Yomi

Yomi is a local LINE MCP server and macOS/Windows desktop client. This file
routes work; it does not require a full repository read.

## Always-on rules

- `.agents/rules/pstack.md` — a repeated mistake is fixed at the highest
  level that works (structure → type/check → proof → text). Reference texts
  live unchanged in `.agents/reference/pstack/`.
- `.agents/rules/one-thing-one-owner.md` — one fact owner, one implementation
  path, one entrypoint per outcome. Call the owner listed there before adding
  a helper, cache, parser, or command path.
- `.agents/rules/release.md` — releasing and syncing the Homebrew tap is one
  command, `npm run release -- <patch|minor|major>`; never hand-edit
  `Formula/yomi.rb`.
- `.agents/rules/installed-runtime.md` — run, verify, and supervise Yomi only
  from a Homebrew or npm/bun global install (`yomi`), never a checkout, npx
  cache, or hand-edited prefix.

## Map

- LINE session/query core: `src/line/core/` — `service.ts` (session),
  `conversation-query.ts` (inbox), `message-box-recency.ts` (boxes/caches),
  `message-content.ts` (presentation), `mention.ts` (mentions),
  `names.ts` (contacts/names), `session-state/` (revision persistence).
- MCP handlers and daemon: `src/mcp/` — `server.ts`, `daemon.ts`
  (HTTP + Unix socket + `/bridge` + auth), `daemon-api.ts` (desktop core API:
  `/api/v1/commands`, media, events, session, login), `handlers/`.
- Desktop/CLI bridge: `src/bridge/` — `contract.ts` (allowlist),
  `commands.ts` (single implementation), `client.ts` (lightweight proxy),
  `events.ts` (session event hub). `run.mjs` only delegates bridgeable
  commands; it never reimplements them.
- Desktop backend: `desktop/mac-native/Core/YomiBackend.swift` (protocol),
  `ProcessBackend.swift` (local CLI), `YomiDaemonBackend.swift` (daemon HTTP
  + SSE), `YomiConnection.swift` (`YomiBackendProvider` selects local/remote).
- Capture/index: `src/search/` — `capture.ts` owns polling, `capture-lock.ts`
  owns single-writer locking, `store.ts` owns SQLite.
- Attention/ambient: `src/attention/`, `src/ambient/`.
- Release and Homebrew tap: `scripts/release.mjs` (`npm run release`) owns
  version bump, tag/release, npm publish wait, tap formula update and brew
  upgrade; `scripts/release-notes.mjs` owns release notes.
- Run `npm run guard:one-owner` before finishing a change that touches any
  owner above.

## Verification and completion

- Build/typecheck: `npm run typecheck` or `npm run build`.
- Lint: `npm run lint` (biome; `npm run lint:fix` for safe fixes).
- Tests: `bun test` (or the owning `*.test.ts` file).
- Owner guard: `npm run guard:one-owner`; it must pass.
- Runtime verification: build/test commands run on the checkout, but a
  runtime or daemon fix is verified through the installed binary after
  `npm run release` (or `npm install -g @rikaidev/yomi@<version>`), never a
  workaround from the npx cache or a build directory.
- Hooks are not optional: never use `--no-verify`. Do not create a
  `git worktree`; deliver in the primary checkout.
- A new guard or rule must be shown failing on the real prior mistake (or a
  synthetic reproduction of it) before claiming it enforces anything.

## Documentation and comments

- Comments explain constraints code cannot show (wire formats, why a cache is
  safe, why a sync is skipped). Do not restate code.
- User-facing strings keep existing contracts (MCP TOON/JSON shapes, desktop
  bridge stdout JSON/text) unless the request changes them.
