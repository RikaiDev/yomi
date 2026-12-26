#!/usr/bin/env node
/**
 * One-thing-one-owner guard.
 *
 * Every rule here failed on a real Yomi regression: a second mention parser,
 * a second message-box fetch, a second sync/revision store, a second data-dir
 * resolver, duplicated message presentation helpers, duplicated media-kind
 * tables, and a second CLI entrypoint that spawned its own LINE session.
 * When a rule fires, the message names the owner to call instead.
 *
 * Usage: node scripts/guards/check-one-owner.mjs [--root <repo-root>]
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const rootArgIndex = process.argv.indexOf('--root')
const root =
  rootArgIndex >= 0 && process.argv[rootArgIndex + 1]
    ? resolve(process.argv[rootArgIndex + 1])
    : scriptRoot

function walk(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir)) {
    const abs = join(dir, entry)
    const stat = statSync(abs)
    if (stat.isDirectory()) {
      walk(abs, out)
    } else if (/\.(ts|tsx|mjs|js)$/.test(entry) && !/\.test\./.test(entry)) {
      out.push(abs)
    }
  }
  return out
}

const srcFiles = walk(join(root, 'src')).map((abs) => ({
  abs,
  rel: relative(root, abs).replaceAll('\\', '/'),
  text: readFileSync(abs, 'utf8'),
}))
const runMjsPath = join(root, 'run.mjs')
const runMjs = existsSync(runMjsPath) ? readFileSync(runMjsPath, 'utf8') : null

const violations = []

function report(rule, rel, line, message) {
  violations.push({ rule, rel, line, message })
}

function scanLines(file, rule, predicate, message, options = {}) {
  const lines = file.text.split('\n')
  lines.forEach((line, index) => {
    if (options.comments !== 'include') {
      const trimmed = line.trim()
      if (
        trimmed.startsWith('//') ||
        trimmed.startsWith('*') ||
        trimmed.startsWith('/*') ||
        trimmed.startsWith('*/')
      ) {
        return
      }
    }
    if (predicate(line, file)) {
      report(rule, file.rel, index + 1, message)
    }
  })
}

const MESSAGE_HELPER_OWNERS = [
  {
    owner: 'src/line/core/message-content.ts',
    names: [
      'messagePlaceholder',
      'messageFallback',
      'richFields',
      'callHistoryPreview',
      'parseEmojiRanges',
      'isRenderableSquareMessage',
      'newestMessageWindow',
      'formatTimestamp',
      'messageAltText',
      'parseMediaText',
      'safeWebUrl',
      'firstWebLink',
      'stickerImageUrl',
    ],
  },
  {
    owner: 'src/line/core/message-box-recency.ts',
    names: ['messageTimestamp', 'latestMessage'],
  },
]
const helperOwnerByName = new Map()
for (const group of MESSAGE_HELPER_OWNERS) {
  for (const name of group.names) helperOwnerByName.set(name, group.owner)
}
const helperDefinitionLine =
  /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_]+)\s*\(/

for (const file of srcFiles) {
  // 1. Inbound mention parsing has one owner: mention.ts.
  if (file.rel !== 'src/line/core/mention.ts') {
    scanLines(
      file,
      'mention-parser',
      (line) => /MENTIONEES/.test(line),
      'parse inbound mentions through parseMentionEntries/parseMentionMids/parseMentionRanges in src/line/core/mention.ts',
    )
  }

  // 2. Message presentation and timing helpers have one owner each.
  scanLines(file, 'message-helper', (line) => {
    const match = line.match(helperDefinitionLine)
    if (!match) return false
    const owner = helperOwnerByName.get(match[1])
    if (!owner) return false
    return file.rel !== owner
  }, 'use the shared helper from its owner module instead of redefining it')

  // 3. The data directory has one resolver.
  if (file.rel !== 'src/util/data-dir.ts') {
    scanLines(
      file,
      'data-dir',
      (line) =>
        /process\.env\.YOMI_DATA_DIR/.test(line) ||
        /['"]\.yomi['"]/.test(line) ||
        /Application Support['"]\s*,\s*['"]yomi['"]/.test(line),
      'use yomiDataPath()/resolveYomiDataDir() in src/util/data-dir.ts',
      { skipComments: true },
    )
  }

  // 4. Message boxes are fetched through the recency owner only.
  if (
    file.rel !== 'src/line/core/message-box-recency.ts' &&
    file.rel !== 'src/line/client/talk-service/query-client.ts'
  ) {
    scanLines(
      file,
      'message-box-query',
      (line) => /getAllMessageBoxes\s*\(/.test(line),
      'call listBoxesByRecency() in src/line/core/message-box-recency.ts (do not page getAllMessageBoxes directly)',
    )
  }

  // 5. Sync checkpoint is advanced in one place and skipped by capture owners.
  if (
    file.rel !== 'src/line/core/conversation-query.ts' &&
    file.rel !== 'src/line/client/sync-service/client.ts'
  ) {
    scanLines(
      file,
      'sync-checkpoint',
      (line) => /syncLongPoll\s*\(/.test(line),
      'call syncConversationCheckpoint() in src/line/core/conversation-query.ts (or poll through capture); do not issue a competing syncLongPoll',
    )
  }

  // 6. Revision persistence has one store; capture_state is a dead second copy.
  if (
    file.rel !== 'src/line/core/session-state/index.ts' &&
    file.rel !== 'src/line/core/conversation-query.ts'
  ) {
    scanLines(
      file,
      'revision-store',
      (line) =>
        /saveSyncRevisions/.test(line) ||
        /saveCaptureState/.test(line) ||
        /capture_state/.test(line) ||
        /setRevisions\s*\(/.test(line),
      'persist revisions through LineSessionState.setRevisions via conversation-query.ts; no saveSyncRevisions/capture_state second store',
    )
  }

  // 7. Contact fetching goes through the cached names owner.
  if (file.rel !== 'src/line/core/names.ts') {
    scanLines(
      file,
      'contact-fetch',
      (line) => /\.client\.getContacts\s*\(/.test(line),
      'resolve contacts through resolveContacts()/resolveConversationNames() in src/line/core/names.ts',
    )
  }

  // 8. Media kind labels have one table.
  if (file.rel !== 'src/line/core/message-content.ts') {
    scanLines(
      file,
      'media-kind-map',
      (line) => /1:\s*'image'/.test(line),
      'use attachmentMediaType()/messageMediaType() in src/line/core/message-content.ts',
    )
  }
}

// 9. Bridgeable commands have one implementation; run.mjs delegates them.
if (runMjs) {
  const contractPath = join(root, 'src/bridge/contract.ts')
  let bridgeNames = []
  if (existsSync(contractPath)) {
    const contract = readFileSync(contractPath, 'utf8')
    const match = contract.match(/BRIDGE_COMMANDS\s*=\s*\[([\s\S]*?)\]\s*as const/)
    if (match) {
      bridgeNames = [...match[1].matchAll(/'([^']+)'/g)].map((m) => m[1])
    }
  }
  const runLines = runMjs.split('\n')
  runLines.forEach((line, index) => {
    for (const name of bridgeNames) {
      if (line.includes("case '" + name + "'")) {
        report(
          'bridge-entrypoint',
          'run.mjs',
          index + 1,
          'bridge command ' + name + ' must stay in src/bridge/commands.ts and route through /bridge; run.mjs only delegates',
        )
      }
    }
    if (/load\('cli\/query'\)/.test(line)) {
      report(
        'bridge-entrypoint',
        'run.mjs',
        index + 1,
        'run.mjs must not load cli/query directly; bridgeable commands live in src/bridge/commands.ts',
      )
    }
  })
}

// 10. Homebrew tap formula sync has one writer: scripts/release.mjs.
function walkReleaseFiles(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir)) {
    const abs = join(dir, entry)
    const stat = statSync(abs)
    if (stat.isDirectory()) {
      walkReleaseFiles(abs, out)
    } else if (
      /\.(mjs|js|ts|sh|bash|yml|yaml)$/.test(entry) &&
      !/\.test\./.test(entry)
    ) {
      out.push(abs)
    }
  }
  return out
}

const releaseOwner = 'scripts/release.mjs'
const releaseScanExempt = new Set([releaseOwner, 'scripts/guards/check-one-owner.mjs'])
const releaseFiles = [
  ...walkReleaseFiles(join(root, 'scripts')),
  ...walkReleaseFiles(join(root, '.github/workflows')),
  ...['pre-commit', 'pre-push']
    .map((name) => join(root, '.githooks', name))
    .filter((abs) => existsSync(abs)),
].map((abs) => ({
  abs,
  rel: relative(root, abs).replaceAll('\\', '/'),
  text: readFileSync(abs, 'utf8'),
}))

const tapMutationPatterns = [
  /Formula\/.*\.rb/,
  /registry\.npmjs\.org\/@rikaidev\//,
  /yomi-\d+\.\d+\.\d+\.tgz/,
]

for (const file of releaseFiles) {
  if (releaseScanExempt.has(file.rel)) continue
  scanLines(
    file,
    'release-owner',
    (line) => tapMutationPatterns.some((pattern) => pattern.test(line)),
    'Homebrew tap formula sync and npm tarball sha256 are owned by scripts/release.mjs (npm run release); do not add a second formula writer',
  )
}

// 11. The daemon and local release verification run from an installed binary
// (Homebrew or npm/bun -g), never the npx cache or a checkout build.
// Proven by README's real npx-daemon lines before this rule existed.
const runtimeScanExempt = new Set(['scripts/guards/check-one-owner.mjs'])
const runtimeFiles = [
  ...(existsSync(join(root, 'README.md'))
    ? [
        {
          rel: 'README.md',
          text: readFileSync(join(root, 'README.md'), 'utf8'),
        },
      ]
    : []),
  ...[
    ...walkReleaseFiles(join(root, 'scripts')),
    ...walkReleaseFiles(join(root, '.github/workflows')),
    ...['pre-commit', 'pre-push']
      .map((name) => join(root, '.githooks', name))
      .filter((abs) => existsSync(abs)),
  ].map((abs) => ({
    rel: relative(root, abs).replaceAll('\\', '/'),
    text: readFileSync(abs, 'utf8'),
  })),
].filter((file) => !runtimeScanExempt.has(file.rel))

const runtimePatterns = [
  {
    pattern: /\bnpx\b[^\n]*@rikaidev\/yomi[^\n]*\bdaemon\b/,
    message:
      'run the daemon from an installed yomi (Homebrew or npm/bun -g), not npx; npm replaces the npx cache on updates',
  },
  {
    pattern: /\.npm\/_npx\b|_npx[\\/]/,
    message:
      'never execute Yomi from the npx cache (~/.npm/_npx); install it with Homebrew or npm/bun -g',
  },
  {
    pattern:
      /\b(?:node|bun|tsx|ts-node)\s+[^\n]*(?:run\.mjs|dist\/|src\/)[^\n]*\bdaemon\b/,
    message:
      'run the daemon from an installed binary (Homebrew or npm/bun -g), not from a checkout or build directory',
  },
]

for (const file of runtimeFiles) {
  for (const { pattern, message } of runtimePatterns) {
    scanLines(file, 'installed-runtime', (line) => pattern.test(line), message)
  }
}

if (violations.length > 0) {
  for (const v of violations) {
    console.error(v.rel + ':' + v.line + ' [' + v.rule + '] ' + v.message)
  }
  console.error(
    'one-owner guard: ' + violations.length + ' violation(s). Fix the caller to use the single owner.',
  )
  process.exit(1)
}

console.log(
  'one-owner guard: ok (' + srcFiles.length + ' source files checked)',
)
