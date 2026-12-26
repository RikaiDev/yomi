# One thing, one owner, one place

Always on. Apply this when adding a new cross-boundary fact, behavior, module,
cache, or entrypoint.

1. One thing: give a unit one reason to change.
2. One place: call the existing owner; if layering prevents that, repair the
   structure instead of copying around the boundary.
3. One owner: record who writes the fact, its valid scope, and the lifetime of
   a cached copy.

A reader that **decides** something asks the owner; only storing, editing, or
printing a copy may touch it directly. A second copy includes frontend
re-derivation of backend truth, aliases without precedence, caches with no
source/lifetime contract, duplicate vocabularies, and alternate entrypoints for
the same outcome. Before adding one, state why the first owner cannot be fixed.

## Yomi owners

| Fact / behavior | Single owner | Do not |
|---|---|---|
| Inbound `contentMetadata.MENTION` parsing | `src/line/core/mention.ts`: `parseMentionEntries`, `parseMentionMids`, `parseMentionRanges`, `mentionsAll` | re-parse `MENTIONEES` in handlers, CLI, ambient |
| Message timestamp / latest message / message-box recency | `src/line/core/message-box-recency.ts`: `messageTimestamp`, `latestMessage`, `boxActivity`, `listBoxesByRecency` | redefine timestamps or call `getAllMessageBoxes` directly |
| Message presentation (placeholders, fallback, rich/Flex, call tokens, media labels, sticker URLs, filenames, emoji ranges, time labels) | `src/line/core/message-content.ts` | copy a helper or a `1: 'image'` map into another surface |
| Conversation list facts (boxes → last message → decrypt → Square → names/contacts → sorted snapshots) | `src/line/core/conversation-query.ts`: `listConversationSnapshots` | each handler/CLI path fetching and shaping its own list |
| Sync checkpoint | `src/line/core/conversation-query.ts`: `syncConversationCheckpoint` | issue a second `syncLongPoll` in a handler while capture polling owns sync |
| Revision persistence | `LineSessionState.setRevisions`, called from `conversation-query.ts` | dead second stores (`capture_state`, `saveSyncRevisions`) |
| Contact/name resolution | `src/line/core/names.ts`: `resolveContacts`, `resolveConversationNames`, `resolveSenderNames`, `contactSummary` | direct `client.getContacts` calls outside it |
| Data directory | `src/util/data-dir.ts`: `yomiDataPath` | reimplement `YOMI_DATA_DIR` / `Application Support/yomi` |
| LINE content-type labels | `src/line/core/constants.ts`: `CONTENT_TYPE_LABELS` | duplicate the enum-to-label map |
| Desktop/bridge command execution | `src/bridge/commands.ts`, routed by `src/bridge/contract.ts` and daemon `/api/v1/commands` + `/bridge` | a second switch/implementation in `run.mjs` or a second LINE session per action |
| Desktop core HTTP API (commands/media/events/session/login) | `src/mcp/daemon-api.ts`, authenticated by `src/mcp/daemon.ts` `authorizeDaemonRequest` | a second HTTP endpoint or auth check for the desktop client |
| Session events for desktop clients | `src/bridge/events.ts` (`createBridgeEventHub`), served as SSE by `daemon-api.ts` | another listener/event emitter over the LINE client |
| Desktop backend selection + connection settings | `desktop/mac-native/Core/YomiConnection.swift`: `YomiBackendProvider`, `YomiConnectionSettings`, `YomiRemoteTokenStore` | constructing backends or reading connection settings in views/AppState |
| Release + Homebrew tap formula sync | `scripts/release.mjs`: `npm run release -- <patch\|minor\|major>` | hand-editing `Formula/yomi.rb` or deriving the npm tarball sha256 in another script |

Cached faces must declare their source and lifetime: the message-box snapshot
and recent-message fallback cache are keyed by the LINE sync `revision` with a
short TTL, so a sync operation invalidates them and no caller keeps stale data.

## Enforcement

`scripts/guards/check-one-owner.mjs` (`npm run guard:one-owner`) fails on
the duplicate patterns above and names the owner to call. It runs in
`.github/workflows/ci.yml` and `.githooks/pre-push`. Every rule in it was
shown failing on the real prior commit before the fix.

The guard is proven by `scripts/guards/check-one-owner.test.mjs`. If a new
repeated mistake appears, extend the guard first (and prove it fails), then
write prose only for the remaining judgment call.
