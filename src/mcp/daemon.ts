/**
 * Yomi MCP Shared Daemon.
 *
 * Runs a single, persistent Yomi instance (holding one LINE session, one
 * Transformers embedding model, and one SQLite search index) as a background
 * daemon. Multiple AI clients (OpenCode, Minimax, Claude Code, Cursor, Agy)
 * share this daemon via HTTP/SSE or transparent stdio proxies, eliminating
 * redundant processes, memory duplication, and session race conditions.
 */

import { execFileSync, spawn } from 'node:child_process'
import { createHash, timingSafeEqual } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  type Stats,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import {
  createServer,
  type Server as HttpServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http'
import {
  createConnection,
  createServer as createNetServer,
  type Server as NetServer,
  type Socket,
} from 'node:net'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import {
  createMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  originValidationResponse,
} from '@modelcontextprotocol/server'
import {
  StdioServerTransport,
  serveStdio,
} from '@modelcontextprotocol/server/stdio'
import { executeBridgeCommand } from '../bridge/commands.js'
import { isBridgeCommand } from '../bridge/contract.js'
import {
  type BridgeMessageFetcher,
  createBridgeEventHub,
} from '../bridge/events.js'
import { LineProtocolService } from '../line/core/service.js'
import { startCapture } from '../search/capture.js'
import { getDefaultEmbedder } from '../search/default-embedder.js'
import { embeddingChildEntry } from '../search/embedding-process.js'
import { openDaemonStderr, startDaemonLogGuard } from '../util/daemon-log.js'
import { yomiDataPath } from '../util/data-dir.js'
import { createCliLogger } from '../util/log.js'
import { checkForUpdate, compareVersions } from '../util/update-check.js'
import { YOMI_VERSION } from '../version.js'
import { handleDaemonApi } from './daemon-api.js'
import { NO_CREDENTIALS_MESSAGE } from './handlers/index.js'
import { fetchLineMessageMedia } from './media.js'
import { buildInstructions, createBuildServer } from './server.js'

const log = createCliLogger('YomiDaemon')

/** Copy Node request headers into Fetch headers without dropping Host/Origin. */
function nodeRequestHeaders(req: IncomingMessage): Headers {
  const headers = new Headers()
  for (const [key, value] of Object.entries(req.headers)) {
    if (value) {
      headers.set(key, Array.isArray(value) ? value.join(', ') : value)
    }
  }
  return headers
}

/**
 * DNS-rebinding guard shared by the browser-reachable HTTP routes.
 *
 * The MCP Streamable HTTP spec requires Host validation; the desktop bridge
 * sits on the same loopback HTTP port and can send messages, so it needs the
 * same check. Non-browser clients send no Origin and pass; a missing Host or a
 * foreign Host/Origin is rejected with the SDK's 403 JSON-RPC error.
 */
function localhostGuard(
  method: string | undefined,
  url: string,
  headers: Headers,
): Response | undefined {
  const webReq = new Request(url, { method, headers })
  return (
    hostHeaderValidationResponse(webReq, localhostAllowedHostnames()) ??
    originValidationResponse(webReq, localhostAllowedOrigins())
  )
}

/** Remote API access decision for one daemon HTTP request. */
export type DaemonAuthorization = 'ok' | 'unauthorized' | 'forbidden'

/**
 * Decide whether a request may use the daemon's command surface.
 *
 * Loopback callers keep the local trust boundary (plus the Host/Origin
 * guard). Any non-loopback caller must present the daemon's bearer token;
 * a daemon without a configured token refuses remote callers outright so a
 * LAN bind can never expose the LINE session by accident.
 */
export function authorizeDaemonRequest(input: {
  remoteAddress: string | undefined
  authorization: string | undefined
  token: string | undefined
}): DaemonAuthorization {
  if (isLoopbackAddress(input.remoteAddress)) return 'ok'
  const expected = input.token ?? ''
  if (!expected) return 'forbidden'
  const header = input.authorization ?? ''
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  if (!match) return 'unauthorized'
  const presented = Buffer.from(match[1])
  const wanted = Buffer.from(expected)
  // Hash both sides first so timingSafeEqual sees equal lengths even when the
  // caller sends a token of a different size.
  const presentedHash = createHash('sha256').update(presented).digest()
  const wantedHash = createHash('sha256').update(wanted).digest()
  return timingSafeEqual(presentedHash, wantedHash) ? 'ok' : 'unauthorized'
}

/** Whether a socket address is one of the loopback forms (v4, v6, mapped v4). */
export function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  const remote = remoteAddress ?? ''
  return (
    remote === '127.0.0.1' ||
    remote === '::1' ||
    remote === '::ffff:127.0.0.1' ||
    remote.startsWith('127.')
  )
}

/** A wildcard bind address is probed through loopback. */
function daemonProbeHost(host: string | undefined): string {
  if (!host || host === '0.0.0.0' || host === '::' || host === '[::]') {
    return DEFAULT_DAEMON_HOST
  }
  return host
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(value))
}

async function readBody(req: IncomingMessage, limit: number): Promise<string> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > limit) throw new Error('request body too large')
    chunks.push(buf)
  }
  return Buffer.concat(chunks).toString('utf8')
}

export const DEFAULT_DAEMON_PORT = 3333
export const DEFAULT_DAEMON_HOST = '127.0.0.1'

export interface DaemonInfo {
  pid: number
  port: number
  host: string
  startedAt: string
  version: string
  /** Absolute dist/ path the daemon loaded its code from. */
  distPath?: string
  /**
   * Fingerprint of dist/ at daemon startup. A mismatch against the current
   * on-disk build means the daemon is running stale code and should restart.
   */
  buildId?: string | null
  /** Unix socket where the daemon serves full stdio MCP sessions. */
  socketPath?: string
}

export function daemonInfoPath(): string {
  return yomiDataPath('daemon.json')
}

/**
 * Path of the Unix socket used for stdio MCP clients.
 *
 * Daemon-owned stdio sessions are served here rather than proxied through the
 * one-shot HTTP endpoint, so protocol negotiation and server-initiated
 * requests stay in the process that owns the LINE service.
 *
 * @returns Absolute socket path in the Yomi data directory. On Windows a
 * Unix domain socket is not a thing — node's `listen()` on a filesystem
 * path fails with EACCES (observed live on the mcpb Windows runner) — so
 * a named pipe is used instead.
 */
export function daemonSocketPath(): string {
  if (process.platform === 'win32') {
    // Deterministic per data dir: hash the daemon.sock path so different
    // data dirs (tests, parallel smokes) get different pipes.
    const hash = createHash('sha256')
      .update(yomiDataPath('daemon.sock'))
      .digest('hex')
      .slice(0, 16)
    return `\\\\.\\pipe\\yomi-daemon-${hash}`
  }
  return yomiDataPath('daemon.sock')
}

/**
 * Machine-wide single-instance guard for the daemon.
 *
 * The pre-check (`getRunningDaemon`) is advisory only: it can miss a daemon
 * that listens on a non-default port while daemon.json is missing, and two
 * `daemon start` calls racing before either binds a port would both pass it.
 * `daemon.lock` closes that hole: the file is created with O_EXCL (atomic),
 * records the owner pid, and is recovered only when the owner pid is provably
 * dead — so a crashed daemon never wedges the next start.
 */
export function daemonLockPath(): string {
  return yomiDataPath('daemon.lock')
}

export interface DaemonLock {
  fd: number
}

/** Thrown by `startDaemonServer` when another live daemon owns the lock. */
export class DaemonAlreadyRunningError extends Error {
  readonly holderPid: number | null

  constructor(holderPid: number | null) {
    const holder = holderPid ? ` (pid ${holderPid})` : ''
    super(
      `Yomi daemon is already running${holder}. Clients proxy to it ` +
        'automatically, or stop it first with `yomi daemon stop`.',
    )
    this.name = 'DaemonAlreadyRunningError'
    this.holderPid = holderPid
  }
}

/**
 * Pid of the live process holding `daemon.lock`, or null when the lock is
 * absent or stale. Used by the supervisor standby to wait out a racing start
 * instead of failing on an "already running" lock.
 */
export function readDaemonLockPid(): number | null {
  try {
    const parsed = parseInt(readFileSync(daemonLockPath(), 'utf8').trim(), 10)
    if (!Number.isFinite(parsed) || parsed <= 0) return null
    try {
      process.kill(parsed, 0)
      return parsed
    } catch {
      return null
    }
  } catch {
    return null
  }
}

export type DaemonLockResult =
  | { locked: true; lock: DaemonLock }
  | { locked: false; holderPid: number | null }

/**
 * Acquire the machine-wide daemon lock.
 *
 * @returns A held lock to pass to `releaseDaemonLock`, or the holder pid when
 * the lock is already owned by a live process.
 */
export function acquireDaemonLock(): DaemonLockResult {
  const file = daemonLockPath()
  const dir = dirname(file)
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, 'wx')
      writeSync(fd, String(process.pid))
      return { locked: true, lock: { fd } }
    } catch (error: any) {
      if (error?.code !== 'EEXIST') {
        throw error
      }
      let holderPid: number | null = null
      try {
        const parsed = parseInt(readFileSync(file, 'utf8').trim(), 10)
        holderPid = Number.isFinite(parsed) && parsed > 0 ? parsed : null
      } catch {
        holderPid = null
      }
      // A live holder keeps the lock — including this very process: two
      // daemons must never share one process either.
      if (holderPid) {
        try {
          process.kill(holderPid, 0)
          return { locked: false, holderPid }
        } catch {}
      }
      // Stale lock (holder dead or pid unreadable) — recover and retry once.
      try {
        unlinkSync(file)
      } catch {}
    }
  }
  return { locked: false, holderPid: null }
}

/**
 * Release a lock acquired by `acquireDaemonLock`. Idempotent; never removes a
 * successor's lock file. The files are compared, not the pids: a successor in
 * the same process writes the same pid.
 *
 * @param lock - The lock returned by a successful `acquireDaemonLock`.
 */
export function releaseDaemonLock(lock: DaemonLock): void {
  const file = daemonLockPath()
  try {
    const held = fstatSync(lock.fd, { bigint: true })
    const current = statSync(file, { bigint: true })
    if (held.ino === current.ino && held.dev === current.dev) {
      unlinkSync(file)
    }
  } catch {}
  try {
    closeSync(lock.fd)
  } catch {}
}

export function readDaemonInfo(): DaemonInfo | null {
  const file = daemonInfoPath()
  if (!existsSync(file)) {
    return null
  }
  try {
    const raw = readFileSync(file, 'utf8')
    const data = JSON.parse(raw) as DaemonInfo
    if (!data.pid || !data.port) {
      return null
    }
    // Verify whether the process is actually alive
    try {
      process.kill(data.pid, 0)
      return data
    } catch {
      // Process is dead, clean up stale state file
      try {
        rmSync(file)
      } catch {}
      return null
    }
  } catch {
    return null
  }
}

export async function isDaemonHealthy(info: DaemonInfo): Promise<boolean> {
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 3000)
    const res = await fetch(
      `http://${daemonProbeHost(info.host)}:${info.port}/health`,
      {
        signal: controller.signal,
      },
    )
    clearTimeout(timer)
    if (!res.ok) {
      return false
    }
    const json = (await res.json()) as { ok?: boolean }
    return json?.ok === true
  } catch {
    return false
  }
}

export async function getRunningDaemon(): Promise<DaemonInfo | null> {
  const info = readDaemonInfo()
  if (!info) {
    // daemon.json is missing — a daemon may still be running on the default
    // port (e.g. it was started by an older version that wrote the file to a
    // different path, or the file was cleaned up). Probe the default port
    // directly so we don't spawn a competing instance.
    const port = process.env.YOMI_PORT
      ? parseInt(process.env.YOMI_PORT, 10)
      : DEFAULT_DAEMON_PORT
    const probe: DaemonInfo = {
      pid: 0,
      port,
      host: DEFAULT_DAEMON_HOST,
      startedAt: '',
      version: '',
    }
    if (await isDaemonHealthy(probe)) {
      // Reconstruct what we can from the health endpoint.
      try {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 3000)
        const res = await fetch(
          `http://${DEFAULT_DAEMON_HOST}:${port}/health`,
          {
            signal: controller.signal,
          },
        )
        clearTimeout(timer)
        const json = (await res.json()) as {
          ok?: boolean
          pid?: number
          version?: string
          uptime?: number
        }
        if (json?.ok === true) {
          const reconstructed: DaemonInfo = {
            pid: json.pid ?? 0,
            port,
            host: DEFAULT_DAEMON_HOST,
            startedAt: '',
            version: json.version ?? '',
          }
          return reconstructed
        }
      } catch {}
    }
    return null
  }
  const healthy = await isDaemonHealthy(info)
  if (healthy) {
    return info
  }
  // Check if PID is still alive. If alive, do NOT delete daemon.json (avoid competing instances)
  try {
    process.kill(info.pid, 0)
    return info
  } catch {
    try {
      rmSync(daemonInfoPath())
    } catch {}
    return null
  }
}

/** A dist/ write counts as finished only after this much mtime silence. */
const DIST_REBUILD_QUIET_MS = 5000

/**
 * Resolve the compiled build directory this module was loaded from.
 *
 * @returns Absolute path to `dist/` in production, `src/` when run from TS
 * sources (bun test) — both are valid fingerprint targets for their runtime.
 */
export function daemonDistPath(): string {
  // dist/mcp/daemon.js → ../ = dist/  (src/mcp/daemon.ts → ../ = src/)
  return fileURLToPath(new URL('../', import.meta.url))
}

/**
 * Fingerprint a compiled build directory by content.
 *
 * Returns null when the directory is missing, unreadable mid-walk (a build is
 * in flight), or still being written — the newest mtime inside the quiet
 * window means `tsc`/`cp` has not finished, and loading or comparing now
 * would snapshot a half-written build.
 *
 * The full content hash is the source of truth, but every client connect used
 * to pay it (read + SHA-256 of every file under dist/) just to answer "is the
 * daemon stale?". A stat-only signature (name+size+mtime per file) now gates
 * the content pass: on a signature match against the persisted cache the
 * stored buildId is reused unread. `tsc` writes always bump mtime and size, so
 * a rebuild can never hide from the signature; the trade — a same-size,
 * same-mtime content edit would be missed — does not exist for a compiler
 * output tree. Under swap pressure this also keeps dist/ pages from being
 * faulted in on every connect.
 *
 * @param distPath - Absolute build directory to fingerprint.
 * @param options - `quietMs` overrides the write-quiet window (0 for tests).
 * @returns Hex fingerprint, or null when no stable fingerprint is available.
 */
export function computeDistBuildId(
  distPath: string,
  { quietMs = DIST_REBUILD_QUIET_MS }: { quietMs?: number } = {},
): string | null {
  if (!existsSync(distPath)) {
    return null
  }
  let entries: string[]
  try {
    entries = readdirSync(distPath, { recursive: true, encoding: 'utf8' })
  } catch {
    return null
  }
  const sorted = entries.sort()

  // Stat pass: newest mtime for the quiet window + the cheap signature that
  // gates the expensive content pass.
  const statHash = createHash('sha256')
  let newestMtime = 0
  for (const entry of sorted) {
    const abs = join(distPath, entry)
    let stat: Stats
    try {
      stat = statSync(abs)
    } catch {
      continue
    }
    if (!stat.isFile()) {
      continue
    }
    newestMtime = Math.max(newestMtime, stat.mtimeMs)
    statHash.update(entry)
    statHash.update('\0')
    statHash.update(String(stat.size))
    statHash.update('\0')
    statHash.update(String(stat.mtimeMs))
    statHash.update('\0')
  }
  if (newestMtime && Math.max(0, Date.now() - newestMtime) < quietMs) {
    return null
  }
  const statFp = statHash.digest('hex')

  const cacheFile = yomiDataPath('dist-fingerprint.json')
  try {
    const cache = JSON.parse(readFileSync(cacheFile, 'utf8')) as {
      distPath?: string
      quietMs?: number
      statFp?: string
      buildId?: string
    }
    if (
      cache.distPath === distPath &&
      cache.quietMs === quietMs &&
      cache.statFp === statFp &&
      typeof cache.buildId === 'string'
    ) {
      return cache.buildId
    }
  } catch {}

  // Content pass: the source of truth, computed only when the stat signature
  // says something changed.
  const hash = createHash('sha256')
  for (const entry of sorted) {
    const abs = join(distPath, entry)
    let stat: Stats
    try {
      stat = statSync(abs)
    } catch {
      continue
    }
    if (!stat.isFile()) {
      continue
    }
    hash.update(entry)
    hash.update('\0')
    try {
      hash.update(readFileSync(abs))
    } catch {
      return null
    }
    hash.update('\0')
  }
  const buildId = hash.digest('hex')
  try {
    writeFileSync(
      cacheFile,
      JSON.stringify({ distPath, quietMs, statFp, buildId }),
      'utf8',
    )
  } catch {}
  return buildId
}

export interface StartDaemonOptions {
  port?: number
  host?: string
  /** Bearer token required for non-loopback API/bridge callers (default `YOMI_DAEMON_TOKEN`). */
  token?: string
  service?: LineProtocolService
  /** Injectable media/message fetchers for route tests. */
  mediaFetcher?: typeof fetchLineMessageMedia
  messageFetcher?: BridgeMessageFetcher
  quiet?: boolean
  /**
   * Run the event-loop stall watchdog (default true). Tests spawn the real
   * server in-process and must opt out: a watchdog exit would kill the test
   * runner, and a parallel test suite can legitimately stall the loop.
   */
  watchdog?: boolean
}

/** Default stall that makes the daemon exit: 4x OpenCode's 5s probe timeout. */
const DEFAULT_WATCHDOG_MAX_STALL_MS = 20_000

export interface EventLoopWatchdogOptions {
  /** How often the loop is sampled (default 5s). */
  intervalMs?: number
  /** Timer drift beyond this means the loop stalled (default 20s, `YOMI_WATCHDOG_MAX_STALL_MS`). 0 disables. */
  maxStallMs?: number
  /** Called instead of `process.exit(1)` — for tests. */
  onStall?: (driftMs: number) => void
  /** When the machine last woke, in epoch milliseconds. Injectable for tests. */
  lastWake?: () => number | null
  /**
   * Whether the daemon's on-disk runtime is still complete. npm replaces an
   * npx cache directory on package updates, deleting the dist/ a running
   * daemon loaded from; such a process can no longer fork its embedding child
   * or import anything, so it must exit for a fresh install to take over.
   */
  isRuntimeIntact?: () => boolean
  /** Called instead of `process.exit(1)` when runtime files vanish — for tests. */
  onRuntimeLost?: () => void
}

/**
 * When this Mac last woke from sleep, a short background wake included.
 *
 * @returns Epoch milliseconds, or null when the system does not say.
 */
function lastWakeTime(): number | null {
  if (process.platform !== 'darwin') return null
  try {
    const out = execFileSync('/usr/sbin/sysctl', ['-n', 'kern.waketime'], {
      encoding: 'utf8',
      timeout: 2000,
    })
    const seconds = Number(out.match(/sec = (\d+)/)?.[1])
    return seconds > 0 ? seconds * 1000 : null
  } catch {
    return null
  }
}

export interface EventLoopWatchdog {
  stop(): void
}

/**
 * Detect a stalled event loop and die cleanly.
 *
 * Under host memory pressure the daemon's pages swap out and the event loop
 * can stall for minutes: the HTTP and Unix-socket servers stay technically
 * alive (the kernel accepts), so every client attaches to a zombie and waits
 * out its request timeouts — observed as a 75-minute outage where nothing
 * recovered the daemon because it never died. Timer drift measures exactly
 * that: an interval scheduled for `intervalMs` that fires `driftMs` late means
 * the loop did not run. Beyond the threshold this daemon exits (the `exit`
 * cleanup releases the lock and socket), and the next client connect
 * auto-starts a fresh one — recovery in seconds instead of never.
 *
 * A sleeping machine leaves the same gap in the clock, and the loop is healthy
 * when it wakes, so a gap that contains a wake is not a stall.
 *
 * A false kill costs one restart; a missed zombie costs every client. The
 * threshold is deliberately far above GC pauses and far below the observed
 * multi-minute stalls.
 */
export function startEventLoopWatchdog(
  options: EventLoopWatchdogOptions = {},
): EventLoopWatchdog {
  const intervalMs = options.intervalMs ?? 5000
  const envStall = process.env.YOMI_WATCHDOG_MAX_STALL_MS
  const envParsed =
    envStall !== undefined && envStall !== '' ? parseInt(envStall, 10) : NaN
  const maxStallMs =
    options.maxStallMs ??
    (Number.isFinite(envParsed) ? envParsed : DEFAULT_WATCHDOG_MAX_STALL_MS)
  if (!Number.isFinite(maxStallMs) || maxStallMs <= 0 || intervalMs <= 0) {
    return { stop() {} }
  }
  const lastWake = options.lastWake ?? lastWakeTime
  let expected = Date.now() + intervalMs
  const timer = setInterval(() => {
    if (options.isRuntimeIntact && !options.isRuntimeIntact()) {
      clearInterval(timer)
      log.error('daemon.runtime_missing', {
        action: 'exiting_for_client_restart',
      })
      if (options.onRuntimeLost) {
        options.onRuntimeLost()
      } else {
        process.exit(1)
      }
      return
    }
    const now = Date.now()
    const drift = now - expected
    const previousSample = expected - intervalMs
    expected = now + intervalMs
    if (drift > maxStallMs) {
      const woke = lastWake()
      // The system reports whole seconds, so allow for the rounding.
      if (woke !== null && woke + 1000 > previousSample) {
        log.info('daemon.resumed_after_sleep', { gapMs: drift })
        return
      }
      log.error('daemon.eventloop_stall', {
        driftMs: drift,
        maxStallMs,
        action: 'exiting_for_client_restart',
      })
      if (options.onStall) {
        options.onStall(drift)
      } else {
        process.exit(1)
      }
    }
  }, intervalMs)
  // The HTTP and socket servers keep the loop alive; the watchdog must never
  // be the thing that does.
  timer.unref?.()
  return { stop: () => clearInterval(timer) }
}

/** Recovery hooks injectable for tests. */
export interface DaemonRecoveryDeps {
  isHealthy?: (info: DaemonInfo) => Promise<boolean>
  stop?: () => Promise<{ stopped: boolean }>
  start?: (options?: { port?: number }) => Promise<DaemonInfo | null>
}

/**
 * Ensure the resolved daemon is actually responsive before clients proxy to it.
 *
 * `getRunningDaemon` returns a pid-alive daemon even when `/health` fails —
 * that is the right anti-duplication call, but it leaves a wedged daemon
 * serving timeouts forever: every client finds it alive, proxies into it, and
 * times out. Here is the escalation the pid check intentionally skips: SIGTERM
 * (the daemon's cleanup releases the lock and socket), then start fresh —
 * `daemon.lock` arbitrates if another client raced us to it.
 */
export async function ensureDaemonResponsive(
  daemon: DaemonInfo,
  deps: DaemonRecoveryDeps = {},
): Promise<DaemonInfo | null> {
  const isHealthy = deps.isHealthy ?? isDaemonHealthy
  const stop = deps.stop ?? stopDaemon
  const start = deps.start ?? startDaemonInBackground
  if (await isHealthy(daemon)) {
    return daemon
  }
  log.warn('daemon.unhealthy_restart', {
    pid: daemon.pid,
    port: daemon.port,
  })
  await stop()
  return start({ port: daemon.port })
}

export async function startDaemonServer(
  options: StartDaemonOptions = {},
): Promise<{ server: HttpServer; port: number; info: DaemonInfo }> {
  // Single-instance gate: refuse before any expensive work (session resume,
  // embedding model) so a second daemon can never come up, whatever the
  // pre-check missed.
  const lock = acquireDaemonLock()
  if (!lock.locked) {
    throw new DaemonAlreadyRunningError(lock.holderPid)
  }

  try {
    return await startDaemonServerLocked(options, lock.lock)
  } catch (error) {
    releaseDaemonLock(lock.lock)
    throw error
  }
}

async function startDaemonServerLocked(
  options: StartDaemonOptions,
  lock: DaemonLock,
): Promise<{ server: HttpServer; port: number; info: DaemonInfo }> {
  const host =
    options.host ?? (process.env.YOMI_DAEMON_HOST || DEFAULT_DAEMON_HOST)
  const token = options.token ?? process.env.YOMI_DAEMON_TOKEN ?? ''
  const mediaFetcher = options.mediaFetcher ?? fetchLineMessageMedia
  const requestedPort =
    options.port ??
    (process.env.YOMI_PORT
      ? parseInt(process.env.YOMI_PORT, 10)
      : DEFAULT_DAEMON_PORT)

  const service = options.service ?? new LineProtocolService()
  service.on('error', (error: any) =>
    log.warn('service.error', { error: error?.message ?? String(error) }),
  )
  const eventHub = createBridgeEventHub(
    service,
    options.messageFetcher ? { fetchMessages: options.messageFetcher } : {},
  )
  const sseResponses = new Set<ServerResponse>()

  const resumed = await service.resumeSession()
  if (!resumed) {
    log.warn('session.resume_failed', { message: NO_CREDENTIALS_MESSAGE })
  } else {
    log.info('session.resumed', { mid: service.profile?.mid ?? null })
    if (process.env.YOMI_NO_CAPTURE !== '1') {
      // Embeddings are enabled by default. Set YOMI_EMBEDDINGS=0 to disable
      // semantic vectors (keyword search still works); capture itself can be
      // disabled with YOMI_NO_CAPTURE=1.
      const embedder =
        process.env.YOMI_EMBEDDINGS === '0' ? undefined : getDefaultEmbedder()
      startCapture(service, embedder).catch((error: any) => {
        log.error('capture.start_failed', {
          error: error?.message ?? String(error),
        })
      })
    }
  }

  const updateNotice = await checkForUpdate()
  if (updateNotice) {
    log.info('update.available', { current: YOMI_VERSION })
  }

  const instructions = buildInstructions(updateNotice)
  const buildServer = createBuildServer(service, instructions)
  const mcpHandler = createMcpHandler(buildServer, {
    legacy: 'stateless',
    onerror: (error) =>
      log.error('server.protocol_error', {
        error: error?.message ?? String(error),
      }),
  })

  const startCaptureIfNeeded = (): void => {
    if (process.env.YOMI_NO_CAPTURE === '1' || service.captureOwner) return
    const embedder =
      process.env.YOMI_EMBEDDINGS === '0' ? undefined : getDefaultEmbedder()
    startCapture(service, embedder).catch((error: any) => {
      log.error('capture.start_failed', {
        error: error?.message ?? String(error),
      })
    })
  }

  const server = createServer(async (req, res) => {
    const remoteAddress = req.socket.remoteAddress
    const loopback = isLoopbackAddress(remoteAddress)
    const authorization = authorizeDaemonRequest({
      remoteAddress,
      authorization: req.headers.authorization,
      token,
    })
    const rejectAuthorization = (): boolean => {
      if (authorization === 'ok') return false
      if (authorization === 'unauthorized') {
        sendJson(res, 401, { error: 'unauthorized' })
      } else {
        sendJson(res, 403, {
          error: 'remote access requires YOMI_DAEMON_TOKEN',
        })
      }
      return true
    }
    // DNS-rebinding guard shared by every browser-reachable loopback route.
    const rejectLocalhostGuard = async (): Promise<boolean> => {
      if (!loopback) return false
      const rejected = localhostGuard(
        req.method,
        `http://${req.headers.host || `${host}:${requestedPort}`}${req.url || '/'}`,
        nodeRequestHeaders(req),
      )
      if (!rejected) return false
      res.writeHead(
        rejected.status,
        Object.fromEntries(rejected.headers.entries()),
      )
      res.end(await rejected.text())
      return true
    }
    const requestUrl = new URL(req.url || '/', 'http://localhost')
    const pathname = requestUrl.pathname

    // Health and status endpoint (loopback open; remote needs the token).
    if (pathname === '/health' || pathname === '/status') {
      if (!loopback && rejectAuthorization()) return
      sendJson(res, 200, {
        ok: true,
        version: YOMI_VERSION,
        pid: process.pid,
        uptime: process.uptime(),
        session: service.profile ? { mid: service.profile.mid } : null,
        loginRequired: service.loginRequired ?? false,
        socketPath: daemonSocketPath(),
        bridge: true,
        commands: true,
        events: true,
      })
      return
    }

    // Desktop bridge shim: execute one allowlisted command against the
    // daemon's single LINE session.
    if (pathname === '/bridge') {
      if (rejectAuthorization()) return
      if (await rejectLocalhostGuard()) return
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'POST only' })
        return
      }
      let raw = ''
      try {
        raw = await readBody(req, 1024 * 1024)
      } catch (error: any) {
        sendJson(res, 413, { error: error?.message ?? String(error) })
        return
      }
      let payload: any
      try {
        payload = JSON.parse(raw || '{}')
      } catch {
        sendJson(res, 400, { error: 'invalid JSON body' })
        return
      }
      const command =
        typeof payload?.command === 'string' ? payload.command : ''
      if (!isBridgeCommand(command)) {
        sendJson(res, 400, { error: 'command not allowed' })
        return
      }
      const args = Array.isArray(payload?.args)
        ? payload.args.filter(
            (value: unknown): value is string => typeof value === 'string',
          )
        : []
      const options =
        payload?.options && typeof payload.options === 'object'
          ? payload.options
          : {}
      const startedAt = Date.now()
      const result = await executeBridgeCommand(service, command, args, options)
      log.info('daemon.bridge', {
        command,
        elapsed_ms: Date.now() - startedAt,
        exit_code: result.exitCode,
      })
      sendJson(res, 200, result)
      return
    }

    // Desktop command API: commands, raw media, SSE events, session, login.
    if (pathname.startsWith('/api/v1/')) {
      if (rejectAuthorization()) return
      if (await rejectLocalhostGuard()) return
      await handleDaemonApi(req, res, requestUrl, {
        service,
        eventHub,
        mediaFetcher,
        sseResponses,
        onSessionEstablished: startCaptureIfNeeded,
      })
      return
    }

    // The MCP endpoint stays loopback-only; remote cores serve the desktop
    // API above, never the unauthenticated protocol surface.
    if (!loopback) {
      sendJson(res, 403, { error: 'loopback only' })
      return
    }

    // Modern / Streamable HTTP & Legacy MCP endpoint
    const url = `http://${req.headers.host || `${host}:${requestedPort}`}${req.url}`
    const headers = nodeRequestHeaders(req)
    const rejectedMcp = localhostGuard(req.method, url, headers)
    if (rejectedMcp) {
      res.writeHead(
        rejectedMcp.status,
        Object.fromEntries(rejectedMcp.headers.entries()),
      )
      res.end(await rejectedMcp.text())
      return
    }

    // Ensure Accept header includes text/event-stream for MCP spec compliance
    const accept = headers.get('accept')
    if (!accept) {
      headers.set('accept', 'application/json, text/event-stream')
    } else if (!accept.includes('text/event-stream')) {
      headers.set('accept', `${accept}, text/event-stream`)
    }

    const body =
      req.method === 'GET' || req.method === 'HEAD'
        ? undefined
        : Readable.toWeb(req)

    const webReq = new Request(url, {
      method: req.method,
      headers,
      body,
      duplex: 'half',
    })

    try {
      const webRes = await mcpHandler.fetch(webReq)
      res.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()))
      if (webRes.body) {
        const reader = webRes.body.getReader()
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          res.write(value)
        }
      }
      res.end()
    } catch (error: any) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          error: { code: -32603, message: error?.message ?? String(error) },
          id: null,
        }),
      )
    }
  })

  await new Promise<void>((resolve, reject) => {
    server.on('error', reject)
    server.listen(requestedPort, host, () => resolve())
  })

  // Serve full stdio MCP sessions over a local Unix socket. This is the path
  // installed CLI clients use: the real serveStdio entry runs in the daemon,
  // so era negotiation and server-initiated elicitation are never proxied
  // through a one-shot HTTP POST.
  const socketPath = daemonSocketPath()
  try {
    mkdirSync(dirname(socketPath), { recursive: true })
    rmSync(socketPath)
  } catch {}
  const activeSockets = new Set<Socket>()
  const socketServer: NetServer = createNetServer((socket) => {
    activeSockets.add(socket)
    socket.once('close', () => activeSockets.delete(socket))
    serveStdio(buildServer, {
      legacy: 'serve',
      transport: new StdioServerTransport(socket, socket),
      onerror: (error) =>
        log.error('server.protocol_error', {
          error: error?.message ?? String(error),
        }),
    })
  })
  await new Promise<void>((resolve, reject) => {
    socketServer.once('error', reject)
    socketServer.listen(socketPath, () => resolve())
  })

  const addr = server.address()
  const actualPort =
    typeof addr === 'object' && addr ? addr.port : requestedPort

  const distPath = daemonDistPath()
  const info: DaemonInfo = {
    pid: process.pid,
    port: actualPort,
    host,
    startedAt: new Date().toISOString(),
    version: YOMI_VERSION,
    distPath,
    socketPath,
    // Snapshot with no quiet window: this process just imported this exact
    // build, so it is complete on disk by construction. "npm run build &&
    // start" lands within the write-quiet window, and a null here would
    // silently disable rebuild detection for the daemon's whole lifetime.
    buildId: computeDistBuildId(distPath, { quietMs: 0 }),
  }

  try {
    const file = daemonInfoPath()
    const dir = dirname(file)
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true })
    }
    writeFileSync(file, JSON.stringify(info, null, 2), 'utf8')
  } catch (err: any) {
    log.warn('daemon.info_write_failed', { error: err?.message ?? String(err) })
  }

  // A launchd/systemd supervisor opens daemon.log itself (StandardErrorPath)
  // and passes it as fd 2, so openDaemonStderr never sees that open. Enforce
  // the same cap from inside the daemon for its whole lifetime.
  const logGuard = startDaemonLogGuard()

  let cleaned = false
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    logGuard.stop()
    process.off('SIGTERM', cleanup)
    process.off('SIGINT', cleanup)
    process.off('exit', cleanup)
    server.off('close', cleanup)
    try {
      rmSync(daemonInfoPath())
    } catch {}
    try {
      rmSync(socketPath)
    } catch {}
    releaseDaemonLock(lock)
    eventHub.stop()
    for (const sse of sseResponses) {
      try {
        sse.end()
      } catch {}
    }
    sseResponses.clear()
    for (const socket of activeSockets) {
      try {
        socket.destroy()
      } catch {}
    }
    activeSockets.clear()
    try {
      socketServer.close()
    } catch {}
    try {
      server.close()
    } catch {}
  }

  process.once('SIGTERM', cleanup)
  process.once('SIGINT', cleanup)
  process.once('exit', cleanup)
  // Closing the HTTP server also tears down the daemon listener, active
  // stdio sessions, socket file and lock — otherwise an in-process caller
  // (tests, embedded use) leaves a live socket server behind after close().
  server.once('close', cleanup)

  if (options.watchdog ?? true) {
    startEventLoopWatchdog({
      isRuntimeIntact: () => existsSync(embeddingChildEntry()),
    })
  }

  if (!options.quiet) {
    log.info('daemon.started', { port: actualPort, host, pid: process.pid })
  }

  return { server, port: actualPort, info }
}

export async function stopDaemon(): Promise<{
  stopped: boolean
  pid?: number
}> {
  let info = readDaemonInfo()
  if (!info) {
    // daemon.json missing: try to discover a running daemon via probe so we
    // can still stop/restart it after upgrades (daemon may predate daemon.json
    // or the file may have been cleaned up).
    info = await getRunningDaemon()
  }
  if (!info) {
    return { stopped: false }
  }

  const pid = info.pid
  if (!pid || pid <= 0) {
    return { stopped: false }
  }

  try {
    process.kill(pid, 'SIGTERM')
    const start = Date.now()
    while (Date.now() - start < 3000) {
      await new Promise((r) => setTimeout(r, 100))
      try {
        process.kill(pid, 0)
      } catch {
        try {
          rmSync(daemonInfoPath())
        } catch {}
        return { stopped: true, pid }
      }
    }
    // Force kill if graceful exit timed out
    try {
      process.kill(pid, 'SIGKILL')
    } catch {}
    try {
      rmSync(daemonInfoPath())
    } catch {}
    return { stopped: true, pid }
  } catch {
    try {
      rmSync(daemonInfoPath())
    } catch {}
    return { stopped: false }
  }
}

/**
 * Start the daemon in a detached background process using the current runtime
 * and entrypoint, then wait until it is healthy. Used for automatic restarts
 * after package updates or dist rebuilds so users do not have to run
 * `yomi daemon restart`.
 */
export async function startDaemonInBackground(
  options: { port?: number } = {},
): Promise<DaemonInfo | null> {
  const port = options.port
  // Prefer the CLI entry this process was started with; fall back to the
  // run.mjs beside this module so test or library contexts can never spawn
  // themselves (e.g. a bun test file) as the daemon.
  let entry = process.argv[1]
  if (!entry?.endsWith('run.mjs')) {
    const candidate = fileURLToPath(
      new URL('../../../run.mjs', import.meta.url),
    )
    if (existsSync(candidate)) {
      entry = candidate
    }
  }
  if (!entry) {
    return null
  }
  const stderrFd = openDaemonStderr()
  let child: ReturnType<typeof spawn>
  try {
    child = spawn(
      process.execPath,
      [
        entry,
        'daemon',
        'start',
        '--foreground',
        // One-shot semantics: this child exists to serve one start. A takeover
        // standby here would linger for every racing client connect.
        '--no-takeover',
        ...(port ? ['--port', String(port)] : []),
      ],
      {
        detached: true,
        // stderr must survive: the daemon's own logs (including the ones that
        // explain a wedge) were previously discarded with 'ignore'.
        stdio: ['ignore', 'ignore', stderrFd],
        env: process.env,
      },
    )
  } finally {
    // The child has its own copy of the fd; the long-lived stdio proxy must
    // not keep daemon.log open or the rotated inode can never be reclaimed.
    if (typeof stderrFd === 'number') {
      try {
        closeSync(stderrFd)
      } catch {}
    }
  }
  child.unref()

  let running: DaemonInfo | null = null
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 100))
    running = await getRunningDaemon()
    if (running) {
      break
    }
  }
  return running
}

/**
 * Whether the daemon's loaded build no longer matches its on-disk dist/.
 *
 * A missing dist/ counts as stale: npm replaces an npx cache directory when
 * the package updates, which removes the running daemon's dist/ underneath
 * it. Previously computeDistBuildId() returned null for a missing directory
 * and the daemon was treated as current, leaving it alive with no files to
 * fork or import.
 */
export function isDaemonRuntimeStale(
  daemon: DaemonInfo,
  { quietMs }: { quietMs?: number } = {},
): boolean {
  if (!daemon.distPath || !daemon.buildId) return false
  if (!existsSync(daemon.distPath)) return true
  const current =
    quietMs === undefined
      ? computeDistBuildId(daemon.distPath)
      : computeDistBuildId(daemon.distPath, { quietMs })
  return current !== null && current !== daemon.buildId
}

/**
 * Ensure the running daemon (if any) matches what should be running: this
 * installed Yomi version, and the build currently on the daemon's own disk.
 * A stale daemon — older version, or its dist/ rebuilt underneath it — is
 * restarted automatically and transparently on the next client connect.
 */
export async function ensureDaemonUpToDate(): Promise<DaemonInfo | null> {
  const daemon = await getRunningDaemon()
  if (!daemon) {
    return null
  }

  const versionStale =
    !!daemon.version && compareVersions(YOMI_VERSION, daemon.version) > 0
  const rebuildStale = isDaemonRuntimeStale(daemon)
  if (!versionStale && !rebuildStale) {
    return daemon
  }

  log.info('daemon.auto_restart', {
    from: daemon.version,
    to: YOMI_VERSION,
    reason: rebuildStale ? 'dist_rebuilt' : 'version',
    port: daemon.port,
  })
  await stopDaemon()
  await new Promise((r) => setTimeout(r, 300))
  const restarted = await startDaemonInBackground({ port: daemon.port })
  if (restarted) {
    log.info('daemon.auto_restarted', {
      version: restarted.version,
      pid: restarted.pid,
      port: restarted.port,
    })
  } else {
    log.warn('daemon.auto_restart_failed', {
      from: daemon.version,
      to: YOMI_VERSION,
    })
  }
  return restarted
}

/** Options for {@link proxyStdioToDaemon}; injectable for tests. */
export interface ProxyStdioOptions {
  stdin?: NodeJS.ReadableStream
  stdout?: NodeJS.WritableStream
  /** Resolve the daemon that currently owns the port/socket. */
  resolveDaemon?: () => Promise<DaemonInfo | null>
  /** How long to keep retrying a dropped daemon connection (default 30000ms). */
  reconnectTimeoutMs?: number
  /** First reconnect delay; doubles up to `reconnectMaxBackoffMs` (100ms). */
  reconnectBackoffMs?: number
  /** Backoff ceiling (1000ms). */
  reconnectMaxBackoffMs?: number
}

interface PendingRequest {
  id: unknown
  key: string
  raw: string
  retried: boolean
  needsSend: boolean
}

interface HandshakeEntry {
  kind: 'request' | 'notification'
  raw: string
  key: string
}

interface DaemonConnection {
  socket: Socket
  alive: boolean
  buffer: string
  /** Waits for a replayed handshake response; false means the socket closed. */
  handshakeWaiters: Map<string, (ok: boolean) => void>
  closed: Promise<void>
  markClosed: () => void
}

function jsonIdKey(id: unknown): string {
  return JSON.stringify(id) ?? 'null'
}

function parseJsonLine(line: string): any | null {
  try {
    return JSON.parse(line)
  } catch {
    return null
  }
}

function isJsonRpcResponse(message: any): boolean {
  return (
    !!message &&
    typeof message === 'object' &&
    typeof message.method !== 'string' &&
    message.id !== undefined &&
    ('result' in message || 'error' in message)
  )
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Attach the CLI's stdio bytes to the daemon's Unix socket. The daemon runs a
 * real `serveStdio` per connection, so no JSON, headers, era negotiation, or
 * server-initiated request is reimplemented here — the CLI is just a pipe.
 *
 * Unlike a raw pipe, this proxy survives a daemon restart or takeover: when
 * the socket drops it resolves the daemon now serving the port, reconnects
 * with bounded backoff, replays the client's handshake to the fresh session,
 * and retries any in-flight request once. The stdio process only exits when
 * the client closes stdin, and only reports a tool error if no daemon comes
 * back within the bound.
 *
 * @param info - Running daemon whose socket should receive this session.
 * @param options - Injectable streams/deps and reconnect bounds (tests).
 */
export async function proxyStdioToDaemon(
  info: DaemonInfo,
  options: ProxyStdioOptions = {},
): Promise<void> {
  const stdin = options.stdin ?? process.stdin
  const stdout = options.stdout ?? process.stdout
  const resolveDaemon = options.resolveDaemon ?? getRunningDaemon
  const reconnectTimeoutMs = options.reconnectTimeoutMs ?? 30_000
  const reconnectBackoffMs = Math.max(1, options.reconnectBackoffMs ?? 100)
  const reconnectMaxBackoffMs = Math.max(
    reconnectBackoffMs,
    options.reconnectMaxBackoffMs ?? 1000,
  )

  const pending = new Map<string, PendingRequest>()
  const handshake: HandshakeEntry[] = []
  const queuedNotifications: string[] = []
  let currentConn: DaemonConnection | null = null
  let socketReady = false
  let clientEnded = false
  let maintenanceRunning = false
  let stdinBuffer = ''
  let resolveDone: () => void = () => {}
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve
  })
  const finishDone = () => {
    stdin.off('data', onClientData)
    stdin.off('end', onClientEnd)
    stdin.off('close', onClientEnd)
    stdin.off('error', onClientEnd)
    resolveDone()
  }

  const writeStdoutLine = (raw: string) => {
    try {
      stdout.write(`${raw}\n`)
    } catch {}
  }

  const writeErrorResponse = (id: unknown, message: string) => {
    writeStdoutLine(
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message },
      }),
    )
  }

  const writeConnLine = (conn: DaemonConnection, raw: string): boolean => {
    if (!conn.alive || conn.socket.destroyed) return false
    try {
      conn.socket.write(`${raw}\n`)
      return true
    } catch {
      return false
    }
  }

  const handleDaemonLine = (conn: DaemonConnection, raw: string) => {
    const message = parseJsonLine(raw)
    if (message && isJsonRpcResponse(message)) {
      const key = jsonIdKey(message.id)
      const waiter = conn.handshakeWaiters.get(key)
      if (waiter) {
        conn.handshakeWaiters.delete(key)
        waiter(true)
        return
      }
      pending.delete(key)
    }
    writeStdoutLine(raw)
  }

  const destroyConn = (conn: DaemonConnection) => {
    conn.markClosed()
    try {
      conn.socket.destroy()
    } catch {}
  }

  const createConn = (socket: Socket): DaemonConnection => {
    let resolveClosed: () => void = () => {}
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve
    })
    const conn: DaemonConnection = {
      socket,
      alive: true,
      buffer: '',
      handshakeWaiters: new Map(),
      closed,
      markClosed: () => {},
    }
    const markClosed = () => {
      if (!conn.alive) return
      conn.alive = false
      conn.buffer = ''
      const waiters = [...conn.handshakeWaiters.values()]
      conn.handshakeWaiters.clear()
      for (const waiter of waiters) waiter(false)
      if (currentConn === conn) {
        currentConn = null
        socketReady = false
      }
      resolveClosed()
    }
    conn.markClosed = markClosed
    socket.on('data', (chunk: Buffer | string) => {
      if (!conn.alive) return
      conn.buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      while (true) {
        const index = conn.buffer.indexOf('\n')
        if (index < 0) break
        const raw = conn.buffer.slice(0, index).replace(/\r$/, '')
        conn.buffer = conn.buffer.slice(index + 1)
        if (!raw.trim()) continue
        handleDaemonLine(conn, raw)
      }
    })
    const onClosed = () => markClosed()
    socket.once('error', onClosed)
    socket.once('close', onClosed)
    socket.once('end', onClosed)
    return conn
  }

  const openSocket = async (socketPath: string): Promise<Socket> => {
    const socket = createConnection(socketPath)
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const finish = (error?: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.off('connect', onConnect)
        socket.off('error', onError)
        if (error) {
          try {
            socket.destroy()
          } catch {}
          reject(error)
        } else {
          resolve()
        }
      }
      const onConnect = () => finish()
      const onError = (error: Error) => finish(error)
      const timer = setTimeout(
        () => finish(new Error('Daemon socket connect timed out')),
        2000,
      )
      socket.once('connect', onConnect)
      socket.once('error', onError)
    })
    return socket
  }

  const replayHandshake = async (conn: DaemonConnection): Promise<void> => {
    for (const entry of handshake) {
      if (!conn.alive) {
        throw new Error('Daemon connection closed during handshake')
      }
      if (entry.kind === 'notification') {
        if (!writeConnLine(conn, entry.raw)) {
          throw new Error('Daemon socket write failed during handshake')
        }
        continue
      }
      await new Promise<void>((resolve, reject) => {
        if (!conn.alive) {
          reject(new Error('Daemon connection closed during handshake'))
          return
        }
        let settled = false
        const settle = (ok: boolean) => {
          if (settled) return
          settled = true
          conn.handshakeWaiters.delete(entry.key)
          if (ok) resolve()
          else reject(new Error('Daemon connection closed during handshake'))
        }
        conn.handshakeWaiters.set(entry.key, settle)
        if (!writeConnLine(conn, entry.raw)) settle(false)
      })
    }
  }

  const waitForConnection = async (
    budgetMs: number,
  ): Promise<DaemonConnection | null> => {
    const deadline = Date.now() + Math.max(0, budgetMs)
    let delay = reconnectBackoffMs
    while (!clientEnded) {
      let daemon: DaemonInfo | null = null
      try {
        daemon = await resolveDaemon()
      } catch {
        daemon = null
      }
      if (daemon) {
        const socketPath = daemon.socketPath ?? daemonSocketPath()
        let conn: DaemonConnection | null = null
        try {
          const socket = await openSocket(socketPath)
          conn = createConn(socket)
          await replayHandshake(conn)
          if (clientEnded) {
            destroyConn(conn)
            return null
          }
          return conn
        } catch {
          if (conn) destroyConn(conn)
        }
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) return null
      await sleep(Math.min(delay, remaining))
      delay = Math.min(delay * 2, reconnectMaxBackoffMs)
    }
    return null
  }

  const failPendingAfterTimeout = () => {
    const seconds = Math.max(1, Math.round(reconnectTimeoutMs / 1000))
    const message =
      `Yomi daemon did not come back within ${seconds}s. ` +
      'Start it with `yomi daemon start` or let its supervisor recover, then retry.'
    for (const entry of pending.values()) {
      writeErrorResponse(entry.id, message)
    }
    pending.clear()
    queuedNotifications.length = 0
  }

  const markPendingForReconnect = () => {
    for (const entry of pending.values()) {
      if (!entry.retried) {
        entry.retried = true
        entry.needsSend = true
      }
    }
  }

  const flushOnReady = (conn: DaemonConnection) => {
    for (const [key, entry] of [...pending]) {
      if (!conn.alive) return
      if (entry.needsSend) {
        if (!writeConnLine(conn, entry.raw)) continue
        entry.needsSend = false
      } else if (entry.retried) {
        pending.delete(key)
        writeErrorResponse(
          entry.id,
          'Yomi daemon connection was lost again while the call was in flight.',
        )
      }
    }
    if (!conn.alive) return
    for (const raw of queuedNotifications.splice(0)) {
      writeConnLine(conn, raw)
    }
  }

  const runSession = async (initial: DaemonConnection | null) => {
    let conn = initial
    if (!conn) {
      conn = await waitForConnection(reconnectTimeoutMs)
      if (!conn) {
        if (!clientEnded) failPendingAfterTimeout()
        return
      }
    }
    if (clientEnded) {
      destroyConn(conn)
      return
    }
    currentConn = conn
    socketReady = true
    flushOnReady(conn)

    while (!clientEnded) {
      await conn.closed
      if (currentConn === conn) {
        currentConn = null
        socketReady = false
      }
      if (clientEnded) {
        finishDone()
        return
      }
      log.warn('daemon.disconnected', { reconnecting: true })
      markPendingForReconnect()
      const next = await waitForConnection(reconnectTimeoutMs)
      if (!next) {
        if (!clientEnded) {
          log.warn('daemon.reconnect_failed', {})
          failPendingAfterTimeout()
        }
        return
      }
      if (clientEnded) {
        destroyConn(next)
        finishDone()
        return
      }
      conn = next
      currentConn = conn
      socketReady = true
      log.info('daemon.reconnected', {})
      flushOnReady(conn)
    }
  }

  const startMaintenance = (initial?: DaemonConnection) => {
    if (maintenanceRunning) return
    maintenanceRunning = true
    void runSession(initial ?? null)
      .catch((error: any) =>
        log.warn('daemon.proxy_loop_error', {
          error: error?.message ?? String(error),
        }),
      )
      .finally(() => {
        maintenanceRunning = false
        if (!clientEnded && !socketReady && pending.size > 0) {
          startMaintenance()
        }
      })
  }

  const ensureConnection = () => {
    if (clientEnded || maintenanceRunning || socketReady) return
    startMaintenance()
  }

  function onClientData(chunk: Buffer | string) {
    stdinBuffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    while (true) {
      const index = stdinBuffer.indexOf('\n')
      if (index < 0) break
      const raw = stdinBuffer.slice(0, index).replace(/\r$/, '')
      stdinBuffer = stdinBuffer.slice(index + 1)
      if (!raw.trim()) continue
      handleClientLine(raw)
    }
  }

  function onClientEnd() {
    if (clientEnded) return
    clientEnded = true
    stdin.off('data', onClientData)
    stdin.off('end', onClientEnd)
    stdin.off('close', onClientEnd)
    stdin.off('error', onClientEnd)
    if (currentConn?.alive) {
      // Half-close the daemon side when the client stops writing, but keep
      // draining its replies until the socket really closes — destroying it
      // on stdin EOF would truncate in-flight tool results.
      try {
        currentConn.socket.end()
      } catch {}
    } else {
      finishDone()
    }
  }

  const handleClientLine = (raw: string) => {
    const message = parseJsonLine(raw)
    if (
      message &&
      typeof message === 'object' &&
      typeof message.method === 'string'
    ) {
      const isRequest = message.id !== undefined && message.id !== null
      if (isRequest) {
        const key = jsonIdKey(message.id)
        const entry: PendingRequest = {
          id: message.id,
          key,
          raw,
          retried: false,
          needsSend: true,
        }
        pending.set(key, entry)
        if (
          message.method === 'initialize' ||
          message.method === 'server/discover'
        ) {
          handshake.push({ kind: 'request', raw, key })
        }
        if (socketReady && currentConn?.alive) {
          if (writeConnLine(currentConn, raw)) {
            entry.needsSend = false
          }
        }
      } else {
        if (message.method === 'notifications/initialized') {
          handshake.push({ kind: 'notification', raw, key: '' })
        }
        if (
          !(
            socketReady &&
            currentConn?.alive &&
            writeConnLine(currentConn, raw)
          )
        ) {
          queuedNotifications.push(raw)
        }
      }
    } else if (
      !(socketReady && currentConn?.alive && writeConnLine(currentConn, raw))
    ) {
      queuedNotifications.push(raw)
    }
    ensureConnection()
  }

  const socketPath = info.socketPath ?? daemonSocketPath()
  const socket = await openSocket(socketPath)
  const initialConn = createConn(socket)

  stdin.on('data', onClientData)
  stdin.on('end', onClientEnd)
  stdin.on('close', onClientEnd)
  stdin.on('error', onClientEnd)
  startMaintenance(initialConn)
  await done
}
