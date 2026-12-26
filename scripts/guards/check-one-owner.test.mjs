import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const guard = fileURLToPath(new URL('./check-one-owner.mjs', import.meta.url))

test('one-owner guard passes on the current repository', () => {
  const result = spawnSync(process.execPath, [guard], { encoding: 'utf8' })
  expect(result.status).toBe(0)
  expect(String(result.stdout)).toContain('one-owner guard: ok')
})

test('one-owner guard fails on the real prior duplicate implementations', () => {
  const root = mkdtempSync(join(tmpdir(), 'yomi-owner-guard-'))
  try {
    mkdirSync(join(root, 'src/cli'), { recursive: true })
    writeFileSync(
      join(root, 'src/cli/query.ts'),
      [
        "const path = process.env.YOMI_DATA_DIR || '.yomi'",
        'await service.client.syncLongPoll(50, 1000)',
        'const boxes = await service.client.getAllMessageBoxes({})',
        'const list = parsed.MENTIONEES',
        'function messageTimestamp(message: any) { return 0 }',
        "const media = { 1: 'image' }",
      ].join('\n'),
    )
    writeFileSync(join(root, 'run.mjs'), "const q = await load('cli/query');\n")
    // Reproduces the stale release-harness.sh sed update of a tap formula.
    mkdirSync(join(root, 'scripts'), { recursive: true })
    writeFileSync(
      join(root, 'scripts/manual-tap.sh'),
      [
        'FORMULA_PATH="$TAP/Formula/$TOOL_NAME.rb"',
        'tarball_url="https://registry.npmjs.org/@rikaidev/$TOOL_NAME/-/$TOOL_NAME-$VERSION.tgz"',
        'sed -i.bak -e \'s/^  sha256 ".*"/  sha256 "$SHA"/\' "$FORMULA_PATH"',
      ].join('\n'),
    )
    // Reproduces the real npx-cache daemon whose dist/ vanished on an update.
    writeFileSync(
      join(root, 'README.md'),
      ['```bash', 'npx @rikaidev/yomi daemon start', '```'].join('\n'),
    )
    writeFileSync(
      join(root, 'scripts/run-daemon-from-cache.sh'),
      'exec "${HOME}/.npm/_npx/ff749a891d446c30/node_modules/@rikaidev/yomi/run.mjs" daemon start --foreground\n',
    )
    const result = spawnSync(process.execPath, [guard, '--root', root], {
      encoding: 'utf8',
    })
    expect(result.status).toBe(1)
    const stderr = String(result.stderr)
    for (const rule of [
      'data-dir',
      'sync-checkpoint',
      'message-box-query',
      'mention-parser',
      'message-helper',
      'media-kind-map',
      'bridge-entrypoint',
      'release-owner',
      'installed-runtime',
    ]) {
      expect(stderr).toContain('[' + rule + ']')
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
