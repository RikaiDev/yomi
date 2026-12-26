import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rewriteYomiFormula, syncHomebrewTap } from './release.mjs'

const FORMULA = [
  'class Yomi < Formula',
  '  desc "Open-source personal LINE MCP server for AI agents"',
  '  homepage "https://github.com/RikaiDev/yomi"',
  '  url "https://registry.npmjs.org/@rikaidev/yomi/-/yomi-0.7.30.tgz"',
  '  sha256 "4ef0e6db65a49dee01e620d1fd7e086968f13064e4bd392d96b55cf900ea7f53"',
  '  license "MIT"',
  '',
  '  def install',
  '    libexec.install "dist", "run.mjs", "package.json", "PRIVACY.md"',
  '  end',
  'end',
  '',
].join('\n')

function git(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function makeTap(root, formula = FORMULA) {
  const remote = join(root, 'remote.git')
  git(['init', '--bare', remote], root)
  const tap = join(root, 'tap')
  git(['init', tap], root)
  git(['checkout', '-b', 'main'], tap)
  git(['config', 'user.email', 'release-test@example.com'], tap)
  git(['config', 'user.name', 'Release Test'], tap)
  mkdirSync(join(tap, 'Formula'))
  writeFileSync(join(tap, 'Formula/yomi.rb'), formula)
  writeFileSync(join(tap, 'README.md'), '# tap\n')
  git(['add', '.'], tap)
  git(['commit', '-m', 'init'], tap)
  git(['remote', 'add', 'origin', remote], tap)
  git(['push', '-u', 'origin', 'main'], tap)
  return { remote, tap }
}

test('rewriteYomiFormula updates the tap tarball url and sha256', () => {
  const sha256 = 'a'.repeat(64)
  const out = rewriteYomiFormula(FORMULA, { version: '0.7.34', sha256 })
  expect(out).toContain('url "https://registry.npmjs.org/@rikaidev/yomi/-/yomi-0.7.34.tgz"')
  expect(out).toContain(`sha256 "${sha256}"`)
  expect(out).not.toContain('yomi-0.7.30.tgz')
})

test('rewriteYomiFormula rejects the old homebrew-core formula shape', () => {
  const legacy = [
    'class Yomi < Formula',
    '  desc "yomi"',
    '  url "https://github.com/RikaiDev/yomi/archive/refs/tags/v0.7.30.tar.gz"',
    '  version "0.7.30"',
    '  sha256 "' + 'b'.repeat(64) + '"',
    'end',
  ].join('\n')
  expect(() => rewriteYomiFormula(legacy, { version: '0.7.34', sha256: 'c'.repeat(64) })).toThrow(
    'Formula/yomi.rb',
  )
})

test('rewriteYomiFormula rejects a formula without the sha256 line', () => {
  const broken = FORMULA.replace(/  sha256 "[0-9a-f]{64}"\n/, '')
  expect(() => rewriteYomiFormula(broken, { version: '0.7.34', sha256: 'c'.repeat(64) })).toThrow(
    'expected npm tarball + sha256 template',
  )
})

test('syncHomebrewTap updates the formula, pushes the tap, and is idempotent', async () => {
  const root = mkdtempSync(join(tmpdir(), 'yomi-tap-sync-'))
  try {
    const { remote, tap } = makeTap(root)
    writeFileSync(join(tap, 'README.md'), '# local edit that must not be committed\n')
    const bytes = Buffer.from('fake npm tarball bytes for 0.7.34')
    const sha256 = createHash('sha256').update(bytes).digest('hex')

    const first = await syncHomebrewTap({ version: '0.7.34', tapDir: tap, tarballBytes: bytes })
    expect(first.changed).toBe(true)
    expect(first.committed).toBe(true)
    expect(first.sha256).toBe(sha256)

    const formula = readFileSync(join(tap, 'Formula/yomi.rb'), 'utf8')
    expect(formula).toContain('yomi-0.7.34.tgz')
    expect(formula).toContain(`sha256 "${sha256}"`)
    expect(git(['log', '-1', '--format=%s'], tap)).toBe('yomi 0.7.34')
    expect(git(['show', '--name-only', '--pretty=format:', 'HEAD'], tap)).toBe('Formula/yomi.rb')
    expect(git(['status', '--porcelain', '--', 'README.md'], tap)).toBe('M README.md')
    expect(git(['--git-dir', remote, 'rev-parse', 'main'], root)).toBe(
      git(['rev-parse', 'HEAD'], tap),
    )
    expect(git(['--git-dir', remote, 'show', 'main:Formula/yomi.rb'], root)).toContain(
      sha256,
    )

    const commitsBefore = git(['rev-list', '--count', 'HEAD'], tap)
    const second = await syncHomebrewTap({ version: '0.7.34', tapDir: tap, tarballBytes: bytes })
    expect(second.changed).toBe(false)
    expect(second.committed).toBe(false)
    expect(git(['rev-list', '--count', 'HEAD'], tap)).toBe(commitsBefore)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('syncHomebrewTap fails without modifying a formula with an unknown layout', async () => {
  const root = mkdtempSync(join(tmpdir(), 'yomi-tap-broken-'))
  try {
    const broken = 'class Yomi < Formula\n  url "https://example.com/yomi.tgz"\nend\n'
    const { tap } = makeTap(root, broken)
    const bytes = Buffer.from('fake npm tarball bytes')
    await expect(syncHomebrewTap({ version: '0.7.34', tapDir: tap, tarballBytes: bytes })).rejects.toThrow(
      'Formula/yomi.rb',
    )
    expect(readFileSync(join(tap, 'Formula/yomi.rb'), 'utf8')).toBe(broken)
    expect(git(['status', '--porcelain', '--', 'Formula/yomi.rb'], tap)).toBe('')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
