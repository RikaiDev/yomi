/**
 * Daemon stderr capture.
 *
 * The daemon was spawned with `stdio: 'ignore'`, so every log line it ever
 * wrote — including the ones that would explain a wedged event loop — went to
 * /dev/null. When the daemon wedged under host memory pressure there was no
 * trace left to diagnose (only behavior: TCP accepts, no MCP responses). This
 * module gives the detached daemon a real stderr: a size-capped file in the
 * Yomi data directory.
 *
 * Rotation is deliberately dumb: at open time, if the log exceeds the cap the
 * current file becomes `<name>.1` (one previous generation kept) and a fresh
 * file starts. Two processes rotating concurrently could interleave renames;
 * the file is advisory and the daemon never fails to start because of it.
 */

import {
  closeSync,
  existsSync,
  fstatSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname } from 'node:path'
import { yomiDataPath } from './data-dir.js'

/** Default cap before the log rotates: enough for days of daemon chatter. */
export const DAEMON_LOG_MAX_BYTES = 5 * 1024 * 1024

/**
 * Open (and if needed rotate) the daemon stderr log.
 *
 * @param options - `maxBytes` overrides the rotation cap (0 keeps everything).
 * @returns A stdio fd value: the opened append fd, or `'ignore'` when the
 *   log cannot be opened — a log that cannot be written must never block the
 *   daemon from starting.
 */
export function openDaemonStderr({
  maxBytes = DAEMON_LOG_MAX_BYTES,
}: {
  maxBytes?: number
} = {}): number | 'ignore' {
  const path = yomiDataPath('daemon.log')
  try {
    const dir = dirname(path)
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true })
    }
    if (maxBytes > 0) {
      try {
        const size = statSync(path).size
        if (size >= maxBytes) {
          try {
            unlinkSync(`${path}.1`)
          } catch {}
          renameSync(path, `${path}.1`)
        }
      } catch {
        // No current log (or unreadable) — nothing to rotate.
      }
    }
    return openSync(path, 'a')
  } catch {
    return 'ignore'
  }
}

/**
 * Rotate the live log behind an already-open stderr fd when it reaches the cap.
 *
 * A supervisor (launchd's StandardErrorPath) opens daemon.log itself and hands
 * it to the daemon as fd 2, so openDaemonStderr never sees that open and could
 * not rotate it: the file grew to 1 GB. This check looks at fd 2's own inode,
 * confirms it is daemon.log, keeps the newest cap-sized slice as `<name>.1`
 * (so a log grown by an older build shrinks rather than being copied whole),
 * and truncates the open file in place. Truncation works with an append fd,
 * while renaming would leave fd 2 pointing at the rotated file.
 *
 * @param options - `maxBytes` overrides the cap; `stderrFd` exists for tests.
 * @returns True when the log was rotated.
 */
export function rotateDaemonLogFd({
  maxBytes = DAEMON_LOG_MAX_BYTES,
  stderrFd = 2,
}: {
  maxBytes?: number
  stderrFd?: number
} = {}): boolean {
  if (maxBytes <= 0) return false
  const path = yomiDataPath('daemon.log')
  try {
    const pathStat = statSync(path)
    const fdStat = fstatSync(stderrFd)
    if (fdStat.ino !== pathStat.ino || fdStat.dev !== pathStat.dev) return false
    if (pathStat.size < maxBytes) return false
    try {
      unlinkSync(`${path}.1`)
    } catch {}
    const keep = Math.min(pathStat.size, maxBytes)
    const readFd = openSync(path, 'r')
    try {
      const buf = Buffer.allocUnsafe(keep)
      readSync(readFd, buf, 0, keep, pathStat.size - keep)
      writeFileSync(`${path}.1`, buf)
    } finally {
      closeSync(readFd)
    }
    ftruncateSync(stderrFd, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Keep a supervised daemon's stderr log under the cap for its whole lifetime.
 *
 * @param options - `maxBytes`, `intervalMs`, and `stderrFd` overrides.
 * @returns A handle whose `check()` runs one pass and `stop()` clears the timer.
 */
export function startDaemonLogGuard({
  maxBytes = DAEMON_LOG_MAX_BYTES,
  intervalMs = 60_000,
  stderrFd = 2,
}: {
  maxBytes?: number
  intervalMs?: number
  stderrFd?: number
} = {}): { check: () => boolean; stop: () => void } {
  const check = () => rotateDaemonLogFd({ maxBytes, stderrFd })
  check()
  const timer = setInterval(check, intervalMs)
  timer.unref?.()
  return { check, stop: () => clearInterval(timer) }
}
