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
  existsSync,
  mkdirSync,
  openSync,
  renameSync,
  statSync,
  unlinkSync,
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
