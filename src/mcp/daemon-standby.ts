/**
 * Supervisor standby for the Yomi shared daemon.
 *
 * The watchdog's recovery design ("exit, and the next client connect
 * auto-starts a fresh daemon") only holds for stdio clients. A supervisor
 * (launchd, systemd, a shell loop) running `daemon start --foreground` is the
 * recovery path for HTTP-only topologies — OpenCode's remote MCP config, for
 * example, can only probe `http://127.0.0.1:3333` and can never spawn a
 * daemon. This module keeps that recovery path honest: when the supervisor's
 * foreground start finds a foreign daemon already serving, it stands by
 * instead of exiting, and takes over the port the moment that daemon dies.
 *
 * The failure this closes (observed live, 2026-12-14): a foreground start
 * that exits 0 on "already running" reads, under launchd
 * `KeepAlive {SuccessfulExit: false}`, as "job finished successfully" — the
 * agent goes dormant, the detached daemon it did not own later dies on a
 * watchdog stall, and the outage has no recovery path.
 */

import type { Server as HttpServer } from 'node:http'
import { createCliLogger } from '../util/log.js'
import {
  type DaemonInfo,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  getRunningDaemon,
  isDaemonHealthy,
  readDaemonLockPid,
  type StartDaemonOptions,
  startDaemonServer,
  stopDaemon,
} from './daemon.js'

const log = createCliLogger('YomiDaemon')

/** Injectable dependencies for `waitForDaemonExit`. */
export interface WaitForDaemonExitDeps {
  isRunning?: () => Promise<DaemonInfo | null>
  isHealthy?: (info: DaemonInfo) => Promise<boolean>
  stop?: () => Promise<{ stopped: boolean }>
  /** How often to re-check (default 2000ms). */
  pollMs?: number
  /** Give up after this long and report false; omit to supervise indefinitely. */
  timeoutMs?: number
}

/**
 * Stand by until no daemon is running, then return true.
 *
 * A supervisor's foreground `daemon start` must not exit when it finds a
 * foreign daemon already serving: with `KeepAlive {SuccessfulExit: false}`
 * the exit reads as "job finished successfully" and launchd stops
 * supervising — so when the serving daemon later dies (watchdog stall,
 * crash), the outage has no recovery path. Waiting here keeps the
 * supervisor's process alive and pointed at the port; the moment the
 * serving daemon exits, the supervisor takes over.
 *
 * A pid-alive but unresponsive daemon holds the lock while serving request
 * timeouts — the same zombie `ensureDaemonResponsive` protects clients
 * from. The standby escalates the same way (SIGTERM via `stopDaemon`,
 * then SIGKILL) instead of waiting on a dead loop forever.
 *
 * @returns true when the port is free and a start may proceed, false when
 *   `timeoutMs` elapsed with a daemon still running.
 */
export async function waitForDaemonExit(
  deps: WaitForDaemonExitDeps = {},
): Promise<boolean> {
  const isRunning = deps.isRunning ?? getRunningDaemon
  const isHealthy = deps.isHealthy ?? isDaemonHealthy
  const stop = deps.stop ?? stopDaemon
  const pollMs = deps.pollMs ?? 2000
  const deadline =
    deps.timeoutMs === undefined ? null : Date.now() + deps.timeoutMs
  while (true) {
    const daemon = await isRunning()
    if (!daemon) {
      return true
    }
    if (daemon.pid > 0 && !(await isHealthy(daemon))) {
      log.warn('daemon.standby_unhealthy', {
        pid: daemon.pid,
        port: daemon.port,
      })
      await stop()
    }
    if (deadline !== null && Date.now() >= deadline) {
      return false
    }
    await new Promise((r) => setTimeout(r, pollMs))
  }
}

export interface StartForegroundDaemonOptions extends StartDaemonOptions {
  /**
   * When a daemon is already running, stand by until it exits and take over
   * the port (default true). Internal detached spawns pass false: their
   * child would otherwise linger as a second supervisor for every racing
   * client connect.
   */
  takeover?: boolean
}

export interface ForegroundDaemonResult {
  started: boolean
  info?: DaemonInfo
  /** The live HTTP server when `started` — callers close it to shut down. */
  server?: HttpServer
  reason?: 'already-running' | 'standby-timeout'
}

/** Injectable dependencies for `startForegroundDaemon`. */
export interface ForegroundDaemonDeps {
  isRunning?: () => Promise<DaemonInfo | null>
  waitForExit?: (deps?: WaitForDaemonExitDeps) => Promise<boolean>
  start?: (
    options: StartDaemonOptions,
  ) => Promise<{ server: HttpServer; port: number; info: DaemonInfo }>
}

function isAlreadyRunningError(
  error: unknown,
): error is Error & { holderPid?: number | null } {
  return (
    error instanceof Error &&
    (error.name === 'DaemonAlreadyRunningError' ||
      /already running/i.test(error.message))
  )
}

/**
 * Run the daemon in the foreground as a supervisor.
 *
 * This is the entry supervisors (launchd, systemd, a shell loop) invoke with
 * `--foreground`. When a daemon is already running, this process stands by
 * until it exits and then takes over the port, so the supervisor never loses
 * sight of a port served by a daemon it does not own — the exact gap that
 * turned a watchdog self-exit into a multi-hour outage (see
 * `waitForDaemonExit`). One-shot semantics remain available with
 * `takeover: false` for internal detached spawns.
 */
export async function startForegroundDaemon(
  options: StartForegroundDaemonOptions = {},
  deps: ForegroundDaemonDeps = {},
): Promise<ForegroundDaemonResult> {
  const isRunning = deps.isRunning ?? getRunningDaemon
  const waitForExit = deps.waitForExit ?? waitForDaemonExit
  const start = deps.start ?? startDaemonServer
  const takeover = options.takeover !== false
  const port = options.port ?? DEFAULT_DAEMON_PORT
  let skipPrecheck = false
  while (true) {
    if (!skipPrecheck) {
      const existing = await isRunning()
      if (existing && !takeover) {
        log.info('daemon.already_running', {
          pid: existing.pid,
          port: existing.port,
        })
        return { started: false, reason: 'already-running', info: existing }
      }
      if (existing) {
        log.info('daemon.standby_waiting', {
          pid: existing.pid,
          port: existing.port,
        })
        const exited = await waitForExit()
        if (!exited) {
          return { started: false, reason: 'standby-timeout' }
        }
        skipPrecheck = true
        continue
      }
    }
    skipPrecheck = false
    try {
      const { info, server } = await start(options)
      return { started: true, info, server }
    } catch (error) {
      if (!isAlreadyRunningError(error)) throw error
      const holderPid = error.holderPid ?? readDaemonLockPid()
      if (!takeover || !holderPid) {
        log.info('daemon.already_running', {
          pid: holderPid ?? 0,
          port,
        })
        const live = await isRunning()
        return {
          started: false,
          reason: 'already-running',
          ...(live ? { info: live } : {}),
        }
      }
      // A racing start holds the lock but daemon.json is not visible yet
      // (or just disappeared). Stand by quietly like any other foreign
      // daemon instead of throwing "already running" — under launchd an
      // uncaught throw is exit 1, which loops KeepAlive forever. Wait for
      // the lock holder to release the lock (or for the daemon to become
      // visible so the top of the loop can wait for its exit). Never kill
      // the racing starter during this wait.
      log.info('daemon.standby_waiting', {
        pid: holderPid,
        port,
      })
      const exited = await waitForExit({
        isRunning: async () => {
          const live = await isRunning()
          if (live) return live
          const holder = readDaemonLockPid()
          if (!holder) return null
          return {
            pid: holder,
            port,
            host: DEFAULT_DAEMON_HOST,
            startedAt: '',
            version: '',
          }
        },
        isHealthy: async () => true,
        stop: async () => ({ stopped: false }),
      })
      if (!exited) {
        return { started: false, reason: 'standby-timeout' }
      }
      skipPrecheck = true
    }
  }
}
