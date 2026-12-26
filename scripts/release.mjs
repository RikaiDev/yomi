#!/usr/bin/env node
/**
 * Single release entrypoint for @rikaidev/yomi.
 *
 * A release is one outcome with several artifacts that must agree: the git
 * tag, the GitHub Release (which triggers npm publish), the published npm
 * tarball, and the Homebrew tap formula (url + sha256). The tap formula used
 * to be edited by hand on every release, which drifted (0.7.31 shipped while
 * the tap stayed at 0.7.30) and had to be rediscovered each time.
 *
 * This script is the only writer for those artifacts. Run:
 *   npm run release -- <patch|minor|major>
 *   npm run release -- --sync-tap <version>   (resume after npm published)
 *
 * Options:
 *   --no-brew-upgrade   update the tap without running brew upgrade locally
 *   --tap-dir <path>    override the Homebrew tap checkout
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PACKAGE_NAME = '@rikaidev/yomi'
const TAP_REPO = 'rikaidev/tap'
const FORMULA_REL = 'Formula/yomi.rb'
const NPM_PUBLISH_TIMEOUT_MS = 600_000
const NPM_PUBLISH_POLL_MS = 5_000

/**
 * Build the npm registry tarball URL for a version. The Homebrew formula
 * points at exactly this URL, so the tap check and the formula share the
 * same derivation.
 */
export function tarballUrl(version) {
  return `https://registry.npmjs.org/${PACKAGE_NAME}/-/${PACKAGE_NAME.split('/')[1]}-${version}.tgz`
}

/**
 * Rewrite the tap formula's npm tarball url and sha256 in place.
 *
 * The formula is intentionally strict: if its layout ever changes, throw
 * instead of guessing or silently leaving a stale sha256 behind. The old
 * global harness ran sed against a homebrew-core path and a version field
 * that the tap formula never had, so it silently updated nothing.
 */
export function rewriteYomiFormula(text, { version, sha256 }) {
  if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(version)) {
    throw new Error(`invalid version: ${version}`)
  }
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error(`invalid sha256: ${sha256}`)
  }
  if (!/^class Yomi < Formula/m.test(text)) {
    throw new Error(`${FORMULA_REL} does not look like the Yomi formula`)
  }
  const pattern =
    /(url "https:\/\/registry\.npmjs\.org\/@rikaidev\/yomi\/-\/yomi-)[0-9]+\.[0-9]+\.[0-9]+(\.tgz"\n  sha256 ")[0-9a-f]{64}(")/
  if (!pattern.test(text)) {
    throw new Error(
      `${FORMULA_REL} does not match the expected npm tarball + sha256 template; update scripts/release.mjs`,
    )
  }
  return text.replace(pattern, `$1${version}$2${sha256}$3`)
}

function git(args, cwd) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  } catch (error) {
    const stderr = error.stderr ? String(error.stderr).trim() : ''
    throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${stderr || error.message}`)
  }
}

function runInherit(command, args, cwd) {
  execFileSync(command, args, { cwd, stdio: 'inherit' })
}

async function fetchTarball(url) {
  const response = await fetch(url, {
    headers: { 'cache-control': 'no-cache' },
  })
  if (!response.ok) {
    throw new Error(`npm tarball not available yet (${response.status}): ${url}`)
  }
  return Buffer.from(await response.arrayBuffer())
}

export function resolveTapDir(explicitTapDir = null) {
  if (explicitTapDir) return resolve(explicitTapDir)
  if (process.env.YOMI_HOMEBREW_TAP_DIR) {
    return resolve(process.env.YOMI_HOMEBREW_TAP_DIR)
  }
  try {
    return execFileSync('brew', ['--repository', TAP_REPO], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  } catch (error) {
    const stderr = error.stderr ? String(error.stderr).trim() : ''
    throw new Error(
      `cannot locate the Homebrew tap (${TAP_REPO}); run brew tap RikaiDev/tap: ${stderr || error.message}`,
    )
  }
}

/**
 * Sync Formula/yomi.rb in the Homebrew tap to a published npm version.
 *
 * Reads the actual npm tarball bytes, hashes them, rewrites the formula,
 * commits only Formula/yomi.rb (never unrelated tap changes), pushes, and
 * verifies the remote branch head matches the local commit. Re-running is
 * safe: an already-correct formula creates no new commit.
 */
export async function syncHomebrewTap({
  version,
  tapDir = resolveTapDir(),
  tarballBytes = null,
  fetchTarballImpl = fetchTarball,
  url = tarballUrl(version),
  push = true,
}) {
  if (!existsSync(tapDir)) {
    throw new Error(`Homebrew tap checkout not found: ${tapDir}`)
  }
  const formulaPath = join(tapDir, FORMULA_REL)
  if (!existsSync(formulaPath)) {
    throw new Error(`formula not found: ${formulaPath}`)
  }
  const bytes = tarballBytes ?? (await fetchTarballImpl(url))
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const before = readFileSync(formulaPath, 'utf8')
  const after = rewriteYomiFormula(before, { version, sha256 })
  const changed = after !== before
  if (changed) {
    writeFileSync(formulaPath, after)
  }

  const formulaDirty = git(['status', '--porcelain', '--', FORMULA_REL], tapDir) !== ''
  let committed = false
  if (formulaDirty) {
    git(['add', FORMULA_REL], tapDir)
    git(['commit', '-m', `yomi ${version}`, '--', FORMULA_REL], tapDir)
    committed = true
  }

  if (push) {
    const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], tapDir)
    git(['push', 'origin', 'HEAD'], tapDir)
    const localHead = git(['rev-parse', 'HEAD'], tapDir)
    const remoteHead = git(['ls-remote', 'origin', `refs/heads/${branch}`], tapDir).split(/\s+/)[0]
    if (remoteHead !== localHead) {
      throw new Error(
        `tap push verification failed: remote ${branch} is ${remoteHead || 'missing'}, local is ${localHead}`,
      )
    }
  }

  return { formulaPath, sha256, changed, committed }
}

function publishRun(tagCommitSha) {
  if (!tagCommitSha) return null
  try {
    const raw = execFileSync(
      'gh',
      [
        'run',
        'list',
        '--workflow=publish.yml',
        '--commit',
        tagCommitSha,
        '--limit',
        '1',
        '--json',
        'status,conclusion,url',
      ],
      { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    )
    const runs = JSON.parse(raw)
    return runs[0] ?? null
  } catch {
    return null
  }
}

async function waitForPublishedTarball(version, tagCommitSha = null) {
  const url = tarballUrl(version)
  const deadline = Date.now() + NPM_PUBLISH_TIMEOUT_MS
  let lastMessageAt = 0
  while (Date.now() < deadline) {
    const run = publishRun(tagCommitSha)
    if (run && (run.conclusion === 'failure' || run.conclusion === 'cancelled')) {
      throw new Error(`publish workflow ${run.conclusion}: ${run.url}`)
    }
    try {
      return await fetchTarball(url)
    } catch (error) {
      if (Date.now() - lastMessageAt >= 15_000) {
        console.log(`waiting for ${url}: ${error.message}`)
        lastMessageAt = Date.now()
      }
    }
    await sleep(NPM_PUBLISH_POLL_MS)
  }
  const run = publishRun(tagCommitSha)
  const hint = run ? `; publish workflow ${run.status}: ${run.url}` : ''
  throw new Error(`timed out waiting for ${url}${hint}`)
}

function upgradeWithBrew(version) {
  console.log(`Running brew upgrade yomi for ${version}`)
  runInherit('brew', ['upgrade', 'yomi'], ROOT)
  const prefix = execFileSync('brew', ['--prefix', 'yomi'], {
    cwd: ROOT,
    encoding: 'utf8',
  }).trim()
  const installed = execFileSync(join(prefix, 'bin', 'yomi'), ['version'], {
    cwd: ROOT,
    encoding: 'utf8',
  }).trim()
  if (installed !== version) {
    throw new Error(`brew installed yomi ${installed}, expected ${version}`)
  }
  console.log(`brew yomi is ${installed}`)
}

function preflight() {
  if (git(['rev-parse', '--abbrev-ref', 'HEAD'], ROOT) !== 'main') {
    throw new Error('release must run from the main branch')
  }
  if (git(['status', '--porcelain'], ROOT) !== '') {
    throw new Error('working tree is not clean; commit or stash changes before releasing')
  }
  git(['fetch', 'origin', 'main'], ROOT)
  const head = git(['rev-parse', 'HEAD'], ROOT)
  const upstream = git(['rev-parse', 'origin/main'], ROOT)
  if (head !== upstream) {
    throw new Error('local main is not synced with origin/main; push or pull first')
  }
  try {
    execFileSync('gh', ['auth', 'status'], { stdio: 'ignore' })
  } catch {
    throw new Error('gh is not authenticated; run gh auth login first')
  }
}

function releaseExists(tag) {
  try {
    execFileSync('gh', ['release', 'view', tag, '--json', 'tagName'], {
      cwd: ROOT,
      stdio: 'ignore',
    })
    return true
  } catch {
    return false
  }
}

function createRelease(tag) {
  const notes = execFileSync(process.execPath, [join(ROOT, 'scripts/release-notes.mjs'), tag], {
    cwd: ROOT,
    encoding: 'utf8',
  })
  const url = execFileSync(
    'gh',
    ['release', 'create', tag, '--title', tag, '--notes', notes],
    { cwd: ROOT, encoding: 'utf8' },
  )
  return url.trim()
}

function parseArgs(argv) {
  const options = { bump: null, syncTap: null, brewUpgrade: true, tapDir: null }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--sync-tap') {
      options.syncTap = argv[(index += 1)] ?? null
      if (!options.syncTap) throw new Error('--sync-tap requires a version')
    } else if (arg === '--no-brew-upgrade') {
      options.brewUpgrade = false
    } else if (arg === '--tap-dir') {
      options.tapDir = argv[(index += 1)] ?? null
      if (!options.tapDir) throw new Error('--tap-dir requires a path')
    } else if (arg === '--help' || arg === '-h') {
      options.help = true
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown option: ${arg}`)
    } else if (!options.bump) {
      options.bump = arg
    } else {
      throw new Error(`unexpected argument: ${arg}`)
    }
  }
  return options
}

function usage() {
  console.log('Usage:')
  console.log('  npm run release -- <patch|minor|major>')
  console.log('  npm run release -- --sync-tap <version>')
  console.log('Options: --no-brew-upgrade, --tap-dir <path>')
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    usage()
    return
  }
  if (options.syncTap && options.bump) {
    throw new Error('choose either a version bump or --sync-tap, not both')
  }

  if (options.syncTap) {
    const version = options.syncTap
    console.log(`Syncing Homebrew tap for published ${version}`)
    const bytes = await waitForPublishedTarball(version)
    const result = await syncHomebrewTap({
      version,
      tapDir: options.tapDir ?? resolveTapDir(),
      tarballBytes: bytes,
    })
    console.log(`tap synced: ${result.formulaPath} (sha256 ${result.sha256})`)
    if (options.brewUpgrade) {
      upgradeWithBrew(version)
    }
    console.log(`release tap sync complete for ${version}`)
    return
  }

  const bump = options.bump
  if (!['patch', 'minor', 'major'].includes(bump)) {
    usage()
    throw new Error('provide a bump (patch|minor|major) or --sync-tap <version>')
  }

  preflight()
  console.log(`Bumping version (${bump})`)
  runInherit('npm', ['version', bump], ROOT)
  const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version
  const tag = `v${version}`
  console.log(`Pushing ${tag}`)
  runInherit('git', ['push', '--follow-tags'], ROOT)

  if (releaseExists(tag)) {
    console.log(`GitHub Release ${tag} already exists`)
  } else {
    console.log(`Creating GitHub Release ${tag}`)
    console.log(createRelease(tag))
  }

  const tagCommitSha = git(['rev-parse', `${tag}^{commit}`], ROOT)
  const bytes = await waitForPublishedTarball(version, tagCommitSha)
  const result = await syncHomebrewTap({
    version,
    tapDir: options.tapDir ?? resolveTapDir(),
    tarballBytes: bytes,
  })
  console.log(`tap synced: ${result.formulaPath} (sha256 ${result.sha256})`)

  if (options.brewUpgrade) {
    upgradeWithBrew(version)
  }
  console.log(`release complete for ${tag}`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`release failed: ${error.message}`)
    process.exit(1)
  })
}
