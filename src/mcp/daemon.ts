/**
 * Yomi MCP Shared Daemon.
 *
 * Runs a single, persistent Yomi instance (holding one LINE session, one
 * Transformers embedding model, and one SQLite search index) as a background
 * daemon. Multiple AI clients (OpenCode, Minimax, Claude Code, Cursor, Agy)
 * share this daemon via HTTP/SSE or transparent stdio proxies, eliminating
 * redundant processes, memory duplication, and session race conditions.
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync,
  existsSync,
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
import { createServer, type Server as HttpServer } from 'node:http'
import {
  createConnection,
  createServer as createNetServer,
  type Server as NetServer,
} from 'node:net'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { createMcpHandler } from '@modelcontextprotocol/server'
import {
  StdioServerTransport,
  serveStdio,
} from '@modelcontextprotocol/server/stdio'
import { LineProtocolService } from '../line/core/service.js'
import { startCapture } from '../search/capture.js'
import { getDefaultEmbedder } from '../search/default-embedder.js'
import { openDaemonStderr } from '../util/daemon-log.js'
import { yomiDataPath } from '../util/data-dir.js'
import { createCliLogger } from '../util/log.js'
import { checkForUpdate, compareVersions } from '../util/update-check.js'
import { YOMI_VERSION } from '../version.js'
import { NO_CREDENTIALS_MESSAGE } from './handlers/index.js'
import { buildInstructions, createBuildServer } from './server.js'

const log = createCliLogger('YomiDaemon')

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
  pid: number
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
      return { locked: true, lock: { fd, pid: process.pid } }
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
 * successor's lock file.
 *
 * @param lock - The lock returned by a successful `acquireDaemonLock`.
 */
export function releaseDaemonLock(lock: DaemonLock): void {
  const file = daemonLockPath()
  try {
    const currentPid = parseInt(readFileSync(file, 'utf8').trim(), 10)
    if (currentPid === lock.pid) {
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
    const res = await fetch(`http://${info.host}:${info.port}/health`, {
      signal: controller.signal,
    })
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
  service?: LineProtocolService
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
  let expected = Date.now() + intervalMs
  const timer = setInterval(() => {
    const now = Date.now()
    const drift = now - expected
    expected = now + intervalMs
    if (drift > maxStallMs) {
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
    const holder = lock.holderPid ? ` (pid ${lock.holderPid})` : ''
    throw new Error(
      `Yomi daemon is already running${holder}. Clients proxy to it ` +
        'automatically, or stop it first with `yomi daemon stop`.',
    )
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
  const host = options.host ?? DEFAULT_DAEMON_HOST
  const requestedPort =
    options.port ??
    (process.env.YOMI_PORT
      ? parseInt(process.env.YOMI_PORT, 10)
      : DEFAULT_DAEMON_PORT)

  const service = options.service ?? new LineProtocolService()
  service.on('error', (error: any) =>
    log.warn('service.error', { error: error?.message ?? String(error) }),
  )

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

  const server = createServer(async (req, res) => {
    // Health and status endpoint
    if (req.url === '/health' || req.url === '/status') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          ok: true,
          version: YOMI_VERSION,
          pid: process.pid,
          uptime: process.uptime(),
          session: service.profile ? { mid: service.profile.mid } : null,
          loginRequired: service.loginRequired ?? false,
          socketPath: daemonSocketPath(),
        }),
      )
      return
    }

    // Modern / Streamable HTTP & Legacy MCP endpoint
    const url = `http://${req.headers.host || `${host}:${requestedPort}`}${req.url}`
    const headers = new Headers()
    for (const [k, v] of Object.entries(req.headers)) {
      if (v) {
        headers.set(k, Array.isArray(v) ? v.join(', ') : v)
      }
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
  const socketServer: NetServer = createNetServer((socket) => {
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

  const cleanup = () => {
    try {
      rmSync(daemonInfoPath())
    } catch {}
    try {
      rmSync(socketPath)
    } catch {}
    releaseDaemonLock(lock)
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

  if (options.watchdog ?? true) {
    startEventLoopWatchdog()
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
  const child = spawn(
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
      stdio: ['ignore', 'ignore', openDaemonStderr()],
      env: process.env,
    },
  )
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
  let rebuildStale = false
  if (daemon.distPath && daemon.buildId) {
    const current = computeDistBuildId(daemon.distPath)
    rebuildStale = current !== null && current !== daemon.buildId
  }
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

/**
 * Attach the CLI's stdio bytes to the daemon's Unix socket. The daemon runs a
 * real `serveStdio` per connection, so no JSON, headers, era negotiation, or
 * server-initiated request is reimplemented here — the CLI is just a pipe.
 *
 * @param info - Running daemon whose socket should receive this session.
 */
export async function proxyStdioToDaemon(info: DaemonInfo): Promise<void> {
  const socketPath = info.socketPath ?? daemonSocketPath()
  const socket = createConnection(socketPath)
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })

  await new Promise<void>((resolve) => {
    let done = false
    // Half-close the daemon side when the client stops writing, but keep
    // draining its replies until the socket really closes — destroying it on
    // stdin EOF would truncate in-flight tool results.
    const finishInput = () => socket.end()
    const finishOutput = () => {
      if (done) return
      done = true
      resolve()
    }
    process.stdin.once('end', finishInput)
    process.stdin.once('close', finishInput)
    socket.once('end', finishOutput)
    socket.once('close', finishOutput)
    socket.once('error', finishOutput)
    process.stdin.pipe(socket)
    socket.pipe(process.stdout, { end: false })
  })
}
