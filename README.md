<!-- rikai-logo -->
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/logo-dark.svg">
    <img src=".github/assets/logo.svg" alt="yomi" width="96" height="96">
  </picture>
</p>

# Yomi (読み) — a personal LINE MCP server

**Yomi lets an AI agent on your computer use your own LINE account.** You can read conversations, catch up on unread messages, search message history, and send replies or images from Claude Desktop, Claude Code, or another MCP client. No bot account, no browser automation, and no LINE Official Account.

*The name reads more than one way. **読み** (yomi) means “reading” — reading messages and the situation. **詠み** (yomi) means “to recite” — reading things back to you. **黄泉** (yomi) is the underworld in Japanese myth; like a messenger returning from Yomi, it brings back messages that are still there to be read.*

Yomi signs in as an extra device on your personal LINE account. It connects to LINE directly, decrypts Letter-Sealing (E2EE) messages and media, and exposes them through a local [MCP](https://modelcontextprotocol.io) server on your machine.

Guides: **[What is a LINE MCP server?](https://rikaidev.github.io/yomi/line-mcp/)** · **[LINE MCP 是什麼？（繁中）](https://rikaidev.github.io/yomi/zh-tw/line-mcp/)** · **[LINE MCP ガイド（日本語）](https://rikaidev.github.io/ja/line-mcp/)**

Reference: **[Install Yomi](https://rikaidev.github.io/yomi/install/)** · **[52 MCP tools](https://rikaidev.github.io/yomi/tools/)** · **[Security and E2EE](https://rikaidev.github.io/yomi/security/)** · **[Changelog](https://rikaidev.github.io/yomi/changelog/)**

Directory: **[Yomi on Glama](https://glama.ai/mcp/servers/RikaiDev/yomi)** — browse the tool schema, quality score, and test it in [MCP Inspector](https://glama.ai/mcp/inspector).

![license](https://img.shields.io/badge/license-MIT-blue) ![runtime](https://img.shields.io/badge/runtime-node%20%7C%20bun-black) ![protocol](https://img.shields.io/badge/MCP-stdio-green) ![npm](https://img.shields.io/badge/npm-@rikaidev%2Fyomi-red) [![yomi on Glama](https://glama.ai/mcp/servers/RikaiDev/yomi/badges/score.svg)](https://glama.ai/mcp/servers/RikaiDev/yomi)

> **Unofficial.** Yomi is an independent personal project, not affiliated with or endorsed by LINE. Using it may conflict with LINE’s Terms of Service, and running an extra client can carry account risk (rate limits or suspension). Use it only with your own account and at your own risk. See [Disclaimer](#disclaimer).

---

## Quick start

### Yomi Desktop preview

Yomi Desktop puts the LINE inbox and a local agent workspace in one native app. It bundles its own runtime (no Node, terminal, or repo setup).

| Platform | Package | Status | Install |
| --- | --- | --- | --- |
| macOS 14+, Apple Silicon | `Yomi-Desktop-macOS-arm64-<version>.dmg` | Developer ID signed and Apple notarized | Open DMG → drag Yomi to Applications → open Yomi |
| Windows 10/11 x64 | `Yomi-Desktop-Windows-x64-<version>-Setup.exe` | Trusted OSS signing application in progress | Download unavailable until signing and installer smoke pass |

Desktop builds are experimental and unofficial. See [desktop release process](DESKTOP-RELEASING.md), [code-signing policy](CODE_SIGNING.md), and [privacy policy](PRIVACY.md).

### MCP server (Claude Desktop / Claude Code / other MCP clients)

#### What you need

- A LINE account
- [Node.js](https://nodejs.org) **v22.13 or newer** (except v23.0–v23.3)
- An MCP client that runs on your machine (Claude Desktop, Claude Code, Cursor, VS Code, Codex, etc.)

> Yomi must run on your own computer. Cloud-only chat apps cannot run it. Do not ask a sandboxed Cowork shell to install Yomi; install it on your machine, then use it from local sessions.

### Pick your client

<details open>
<summary><strong>Claude Desktop — one-click install (recommended, no terminal)</strong></summary>

Claude Desktop includes its own Node runtime.

1. Download the bundle for your machine from the [latest release](https://github.com/RikaiDev/yomi/releases/latest):

   | Machine | File |
   | --- | --- |
   | Windows (Intel/AMD) | `yomi-win32-x64.mcpb` |
   | Mac (Apple Silicon) | `yomi-darwin-arm64.mcpb` |
   | Linux (x64) | `yomi-linux-x64.mcpb` |

2. In Claude Desktop, open **Settings → Extensions** and drag the file there (or double-click it).
3. Review permissions and click **Install**.
4. Start a conversation and say: *“Log in to LINE.”*

</details>

<details>
<summary><strong>Claude Desktop — manual config (npx)</strong></summary>

1. Find `npx`:
   - macOS / Linux: `which npx`
   - Windows: `where npx`

2. Open the Claude Desktop config:
   - macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
   - Windows: `%APPDATA%\Claude\claude_desktop_config.json`

   > **Windows (MSIX):** if Yomi does not appear after restart, also copy the config to `%LOCALAPPDATA%\Packages\Claude_pzs8sxrjxfjjc\LocalCache\Roaming\Claude\claude_desktop_config.json` ([claude-code#26073](https://github.com/anthropics/claude-code/issues/26073)).

3. Add Yomi (replace the command path with your real `npx` path):

```json
{
  "mcpServers": {
    "yomi": {
      "command": "/opt/homebrew/bin/npx",
      "args": ["@rikaidev/yomi"]
    }
  }
}
```

If login works but search fails with `No such built-in module: node:sqlite`, your client is using an old Node. Put a supported Node’s directory at the front of `PATH`:

```json
"yomi": {
  "command": "<your npx path>",
  "args": ["-y", "@rikaidev/yomi"],
  "env": { "PATH": "<dir with supported node><: or ;><base PATH>" }
}
```

Use `:` on macOS/Linux and `;` on Windows. Keep a normal base PATH after it. Setting `command` to `node` is not enough because `npx` still resolves `node` from `PATH`.

4. Quit and reopen Claude Desktop. Confirm Yomi appears under **Settings → Developer**.

</details>

<details>
<summary><strong>Claude Code</strong></summary>

```bash
claude mcp add yomi -- npx @rikaidev/yomi
```

Start a new `claude` session. To pin Node explicitly:

```bash
claude mcp add yomi -e PATH="$(dirname "$(command -v node)"):$PATH" -- npx -y @rikaidev/yomi
```

If you run this inside a clone of this repo, use `@rikaidev/yomi@latest`.

</details>

<details>
<summary><strong>Other MCP clients</strong></summary>

Standard config:

```json
{
  "mcpServers": {
    "yomi": {
      "command": "npx",
      "args": ["@rikaidev/yomi"]
    }
  }
}
```

<details><summary>Cursor</summary>

`Cursor Settings` → `MCP` → `Add new MCP Server` → name `yomi`, command type, value: `npx @rikaidev/yomi` (or add to `.cursor/mcp.json`).
</details>

<details><summary>VS Code (GitHub Copilot)</summary>

Add to `.vscode/mcp.json`:

```json
{
  "servers": {
    "yomi": {
      "command": "npx",
      "args": ["@rikaidev/yomi"]
    }
  }
}
```
</details>

<details><summary>opencode</summary>

Add to `~/.config/opencode/opencode.json`:

```json
{
  "mcp": {
    "yomi": {
      "type": "local",
      "command": ["npx", "@rikaidev/yomi"],
      "enabled": true
    }
  }
}
```
</details>

<details><summary>Codex</summary>

```bash
codex mcp add yomi npx @rikaidev/yomi
```

Or `~/.codex/config.toml`:

```toml
[mcp_servers.yomi]
command = "npx"
args = ["@rikaidev/yomi"]
```
</details>

<details><summary>Cline / Windsurf / Amp / Goose / Grok</summary>

- Cline (`cline_mcp_settings.json`): `{"mcpServers":{"yomi":{"type":"stdio","command":"npx","args":["-y","@rikaidev/yomi"]}}}`
- Windsurf: add the standard config to `~/.codeium/windsurf/mcp_config.json`.
- Amp: `amp mcp add yomi -- npx @rikaidev/yomi`
- Goose: Advanced settings → Extensions → Add custom extension → name `yomi`, type `STDIO`, command `npx @rikaidev/yomi`
- Grok: `grok mcp add yomi -- npx @rikaidev/yomi`
</details>

</details>

### Verify the install

`yomi version` only confirms the package can start. To confirm the Node runtime can open Yomi’s local database (needed for search/scope/capture), call `get_scope_policy` from your MCP client. It does not require LINE login.

```bash
npx @rikaidev/yomi status
```

---

## Log in to LINE

Yomi signs in as an extra LINE device on your own account.

**Recommended:** use **`secondary` + `email`**.  
`secondary` keeps the official LINE desktop app signed in. `email` login has been verified live.

### Before you start (phone setting)

On your primary phone, turn on:

**設定 › 我的帳號 › 允許自其他裝置登入**  
(*Settings › Account › Allow login on other devices*)

If this is off, LINE will not show the approval prompt and login cannot finish.

### Step 1: Choose a device slot

| Device slot | When to use it | What to expect |
| --- | --- | --- |
| **`secondary`** (default) | Normal use | Works alongside the official LINE desktop app. |
| **`primary`** | Only if you intentionally want the desktop-app slot | Signing in as `primary` signs the official LINE desktop app out. Signing into the desktop app later signs this Yomi session out. (Verified live 2026-12-09.) |

### Step 2: Choose a login method

| Method | Good for | What happens |
| --- | --- | --- |
| **`email`** | Most people | You enter your LINE email/password in a form shown by the client (the password is not passed as a tool argument). Yomi shows a PIN; enter it on your phone. |
| **`qr`** | No password typing | Yomi shows a QR code. Scan it with LINE on your phone and approve the new device. |
| **`phone`** | `primary` slot only right now | You confirm phone number/region and approve on your phone. `primary` phone login was verified live on 2026-12-09. `secondary` phone login is not currently usable because LINE refuses token issuance for the tested non-desktop device types. |

### Current status (verified 2026-12-09)

| Device slot | phone | email | qr |
| --- | --- | --- | --- |
| **primary** (`DESKTOPMAC`) | verified | verified | verified (signs out official desktop app) |
| **secondary** (`ANDROIDSECONDARY`) | not usable (server refuses non-desktop device types) | verified | verified |

Notes:
- `secondary + email`: verified live (TCompact, `/api/v4p/rs`, can coexist with desktop app).
- `secondary + qr`: verified live.
- `primary + phone/email/qr`: verified live. QR uses the desktop-app slot and signs the official desktop app out.
- `secondary + phone`: reaches the flow, but token issuance is refused by LINE for tested device types (including `IOSIPAD` at `loginV2` with `code=0`). The option remains available so it can be tested again.

### How to log in

**In an MCP client (Claude Desktop / Claude Code / etc.)**

- Call `login` with `method` set to `email`, `qr`, or `phone`.
- `identity` is optional and defaults to `secondary`.
- For `email`, enter credentials in the client form.
- For `qr`, scan the QR code.
- Call `login_complete` to finish (it waits for approval and relays the PIN when needed).
- Use `logout` to revoke the session and clear local credentials.

Example prompt:

> “Log into LINE with email login (secondary device).”

**In a terminal**

```bash
npx @rikaidev/yomi login secondary email
npx @rikaidev/yomi login secondary qr
npx @rikaidev/yomi login primary phone
npx @rikaidev/yomi login          # show options and status, then choose
npx @rikaidev/yomi logout
npx @rikaidev/yomi status
```

Phone-number login accepts local (`0918...`) and international (`+886918...`) formats. The region is derived from international numbers and remembered after the first login.

After a successful login, Yomi stores session data locally (token, refresh token, certificate, E2EE keychain). Future logins can skip the PIN when LINE accepts the stored certificate.

> `ui://yomi/login` (MCP Apps) is an experimental display-only login card for clients that support interactive MCP views. It is not required for login.

---
## What you can do

Yomi provides 52 MCP tools. Large read results use [TOON](https://github.com/toon-format/toon) to reduce tokens. Small status/write results return compact JSON. Errors are plain text.

### Reading

| Tool | What it does |
| --- | --- |
| `get_unread_digest` | Fetch unread conversations and recent messages (decrypted, sender names resolved). Read-only; does not mark messages read. |
| `list_conversations` | List chats/groups/rooms with unread counts, last-message preview, and last-message time. |
| `get_chat_messages` | Read one conversation (decrypted). Supports pagination with `before`. Includes mention metadata when present. |
| `get_message_media` / `get_message_image` | Fetch a decrypted attachment (image/video/audio/file). |
| `find_contact` / `list_contacts` | Look up contacts by name, or list contacts. |
| `search_contact` | Look up by LINE ID / phone / ticket (read-only; does not add friends). |
| `get_group_members` | List members of a group. Returns a clear error for rooms without a group record. |

### Insight

| Tool | What it does |
| --- | --- |
| `get_insight` | Build a local context summary (connectors/bridges, per-chat reply rhythm, conversations waiting on your reply). It reports structure and statistics; the agent interprets meaning from message text. |

### Style

| Tool | What it does |
| --- | --- |
| `get_style_profile` | Return measured style statistics, saved writing rules (with evidence/limits), and vocabulary seen in a conversation. |
| `get_style_evidence` | Show source messages used as evidence for style rules. |
| `add_style_rule` | Save a style rule with evidence and applicability. |
| `get_style_rules` | List active style rules (optionally include superseded ones). |

### Writing (real actions)

| Tool | What it does |
| --- | --- |
| `send_message` | Send an E2EE text message now. Optional `mentions` creates real LINE mentions. |
| `send_image` | Encrypt, upload, and send an image now (1:1, groups, rooms). |
| `mark_read` | Send a read receipt (explicit only). |

### Search (local)

| Tool | What it does |
| --- | --- |
| `search_messages` | Search indexed messages across conversations (keyword + semantic when available). Returns which mode was used. |
| `collect_messages` | Index messages into the local DB. Embeddings for semantic search are added in the background. |

### Privacy / scope (local, no LINE login needed)

| Tool | What it does |
| --- | --- |
| `exclude_chats` | Exclude a chat from indexing and delete its already-indexed local data. |
| `include_chats` | Re-allow a chat (does not restore deleted local data). |
| `list_excluded_chats` / `get_scope_policy` | Show excluded chats / privacy policy. |

### Session

| Tool | What it does |
| --- | --- |
| `login` / `login_complete` | Log in with a device slot (`primary`/`secondary`, default `secondary`) and method (`phone`/`email`/`qr`). `login_complete` finishes the pending login. |
| `logout` | Revoke the session server-side and clear stored credentials. |

---

## Search

LINE has no cross-conversation search. Yomi builds a local one in a gitignored SQLite database (`data/search-index.db`). Nothing leaves your machine.

Search combines keyword search (FTS5/bm25, bigram-preprocessed for CJK) and, when embeddings exist, semantic search. Results are fused with Reciprocal Rank Fusion. The response `mode` reports which methods were used.

Semantic search uses `onnx-community/embeddinggemma-2-ONNX` via transformers.js. Embedding inference runs locally on CPU, in a separate process, while the machine is idle.

**One-time model download:** the first `collect_messages` or `search_messages` may download the model (~90 MB) from HuggingFace and cache it locally. After that, search runs offline. The download carries no message content and no LINE data. For an air-gapped setup, pre-populate the transformers.js cache before first search.

---

## Secondary-device limits (important)

Yomi runs as a **secondary device**. That affects what it can read:

- **Groups without Letter Sealing:** plaintext on LINE servers; full history/media available.
- **Groups with Letter Sealing (E2EE):** encrypted with a rotating group key. LINE gives a device only the current key, not older keys. Messages encrypted under an older key epoch may be undecryptable. The boundary is the last key rotation, not when you installed Yomi. Yomi never creates/rotates group keys.
- **1:1 media:** decryptable when Yomi has the account E2EE keychain (synced during pairing).
- **1:1 history backfill:** LINE may not provide old 1:1 history to a secondary device. Messages received while Yomi is connected decrypt normally; older history may be missing.

When decryption fails, Yomi returns an explicit `missing_decrypt_material` error. It does not fabricate placeholders.

---

## Running multiple clients

Each MCP client launches its own process. By default, the first connection starts one shared local daemon and later clients connect to it over a local Unix socket (or a Windows named pipe). This avoids duplicate LINE sessions and duplicate embedding-model loads.

Run the daemon through the installed `yomi` (Homebrew or `npm install -g @rikaidev/yomi`). Do not launch the daemon through `npx`: npm replaces the npx cache on updates, which deletes the files a running daemon loaded.

```bash
yomi daemon status
yomi daemon stop
yomi daemon start
```

Set `YOMI_STANDALONE=1` to run one server per client.

### Keeping the daemon alive for HTTP-only clients

The daemon watches its own event loop: when the machine is overloaded and the
loop wedges, the daemon exits so the next client connect can start a fresh
one. Stdio clients (Claude Desktop, Claude Code, Cursor) auto-start that
replacement. HTTP-only clients — an OpenCode `remote` MCP entry, for example —
can only probe the daemon's URL, so they see connection refused until
something restarts the daemon.

If all of your clients connect over HTTP, run the daemon under a supervisor
(macOS launchd, Linux systemd) with `yomi daemon start --foreground`. A
supervised start never quietly exits when a daemon is already running: it
stands by, and takes over the port the moment that daemon exits, so the
supervisor keeps the daemon available instead of losing track of it.

The daemon also caps its own stderr log at 5 MiB while it runs (keeping one
previous generation as `daemon.log.1`), so a supervisor that opens
`daemon.log` through `StandardErrorPath` does not let it grow without bound.

### Desktop core API and remote server

The macOS desktop app uses a local daemon through its command API
(`/api/v1/commands/<name>`, `/api/v1/media`, `/api/v1/session`,
`/api/v1/login`, and `/api/v1/events` for server-sent events) and falls back
to the bundled CLI when no daemon is available. The same API can serve a
desktop on another machine:

```bash
YOMI_DAEMON_HOST=0.0.0.0 YOMI_DAEMON_TOKEN="$(openssl rand -hex 32)" \
  yomi daemon start --foreground
```

Non-loopback callers must present the bearer token; loopback keeps the local
trust boundary and the Host/Origin guard. `/mcp` stays loopback-only. The
desktop stores the token in the macOS Keychain and selects "Yomi server" on
the login screen or under Settings → Core connection.

---
## Development

For contributors (requires [bun](https://bun.sh) or Node.js 24+; `.nvmrc` pins 24):

```bash
bun install                 # or npm install
npm run build               # compile src/ to dist/
node run.mjs                # run stdio MCP server
node run.mjs login          # run login flow in terminal
npm test                    # bun test
```

`run.mjs` loads compiled `dist/` only. To test a released package instead of your working tree:

```bash
npm install -g @rikaidev/yomi@<version>
```

```text
src/
  line/     LINE protocol core (Thrift/TCompact, E2EE/Letter-Sealing, Talk/Auth/Sync, login)
  auth/     Credential store (macOS Keychain, JSON fallback)
  search/   Local SQLite + FTS5 index and transformers.js embedding pipeline
  mcp/      MCP stdio server (tools, handlers, login UI)
  util/     stderr logger ([TAG] prefix)
```

Everything human-readable goes to **stderr**. **stdout is reserved for MCP JSON-RPC**. Do not add `console.log` on server paths.

### MCP naming convention

MCP tool names/arguments/result keys are **snake_case** (`chat_id`). Internal TypeScript/DB code is **camelCase** (`chatId`). Conversion happens only in `src/mcp/case-convention.ts`.

---

## Privacy

By default Yomi indexes conversations into a local on-device search index (`data/search-index.db`) so search works across chats. You can exclude chats at any time (`exclude_chats` also purges already-indexed local data).

No message content is uploaded by Yomi. The only non-LINE network call Yomi itself makes is the optional one-time embedding model download from HuggingFace on first semantic search (model weights only; no message content, no LINE data). See [`PRIVACY.md`](PRIVACY.md) and `get_scope_policy`.

---

## Disclaimer

Yomi is an independent, unofficial personal project. It is not affiliated with, authorized, or endorsed by LINE Corporation. “LINE” is a trademark of its owner.

Using Yomi may violate LINE’s Terms of Service and may carry account risk. Use it only for your own account and data. The software is provided “as is”, without warranty. See [`LICENSE`](LICENSE).

## Acknowledgments

Yomi’s LINE protocol implementation was informed by:

- [evex-dev/linejs](https://github.com/evex-dev/linejs) (MIT)
- [DeachSword/CHRLINE](https://github.com/DeachSword/CHRLINE) (BSD-3-Clause)
- [er1ce/LINE-Protocol](https://github.com/er1ce/LINE-Protocol) (Apache-2.0)

See [`NOTICE`](NOTICE).

## License

MIT
