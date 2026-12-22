/**
 * Unit tests for the supervisor standby (`daemon start --foreground`
 * takeover path).
 *
 * The standby exists so a supervisor never goes dormant while a foreign
 * daemon serves the port — the recovery gap that turned a watchdog
 * self-exit into a multi-hour outage. The decision logic is tested with
 * injected deps (the `ensureDaemonResponsive` pattern); one test starts a
 * real daemon to pin the end-to-end supervisor contract.
 */

import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { YOMI_VERSION } from '../version.js'
import {
  DaemonAlreadyRunningError,
  type DaemonInfo,
  daemonInfoPath,
  daemonLockPath,
} from './daemon.js'
import { startForegroundDaemon, waitForDaemonExit } from './daemon-standby.js'

// Hermetic data dir: the real-start test below writes daemon.json and the
// lock — they must never touch (or kill!) the machine's actual running
// daemon. (daemon.test.ts sets its own temp dir; whichever loads last wins,
// and both are hermetic.)
process.env.YOMI_DATA_DIR = mkdtempSync(
  join(tmpdir(), 'yomi-standby-test-data-'),
)

const runningDaemon = (pid = 4242): DaemonInfo => ({
  pid,
  port: 3333,
  host: '127.0.0.1',
  startedAt: '',
  version: YOMI_VERSION,
})

describe('waitForDaemonExit', () => {
  test('returns true immediately when no daemon is running', async () => {
    let polls = 0
    const exited = await waitForDaemonExit({
      isRunning: async () => {
        polls++
        return null
      },
    })
    expect(exited).toBe(true)
    expect(polls).toBe(1)
  })

  test('returns true once the running daemon exits', async () => {
    const daemon = runningDaemon()
    let calls = 0
    const exited = await waitForDaemonExit({
      isRunning: async () => {
        calls++
        return calls === 1 ? daemon : null
      },
      isHealthy: async () => true,
      pollMs: 5,
    })
    expect(exited).toBe(true)
    expect(calls).toBe(2)
  })

  test('reports false on timeout while a daemon keeps running', async () => {
    const daemon = runningDaemon()
    const exited = await waitForDaemonExit({
      isRunning: async () => daemon,
      isHealthy: async () => true,
      pollMs: 10,
      timeoutMs: 50,
    })
    expect(exited).toBe(false)
  })

  test('a healthy daemon is left alone while standing by', async () => {
    const daemon = runningDaemon()
    let stops = 0
    const exited = await waitForDaemonExit({
      isRunning: async () => daemon,
      isHealthy: async () => true,
      stop: async () => {
        stops++
        return { stopped: true, pid: daemon.pid }
      },
      pollMs: 10,
      timeoutMs: 50,
    })
    expect(exited).toBe(false)
    expect(stops).toBe(0)
  })

  test('a zombie daemon (pid-alive, health failing) is stopped so the standby can take over', async () => {
    const daemon = runningDaemon()
    let stops = 0
    let calls = 0
    const exited = await waitForDaemonExit({
      isRunning: async () => {
        calls++
        return calls === 1 ? daemon : null
      },
      isHealthy: async () => false,
      stop: async () => {
        stops++
        return { stopped: true, pid: daemon.pid }
      },
      pollMs: 5,
    })
    expect(exited).toBe(true)
    expect(stops).toBe(1)
  })

  test('a daemon reconstructed without a pid (port probe) is waited out, not stopped', async () => {
    const daemon = runningDaemon(0)
    let stops = 0
    const exited = await waitForDaemonExit({
      isRunning: async () => daemon,
      isHealthy: async () => false,
      stop: async () => {
        stops++
        return { stopped: false }
      },
      pollMs: 10,
      timeoutMs: 40,
    })
    expect(exited).toBe(false)
    expect(stops).toBe(0)
  })
})

describe('startForegroundDaemon', () => {
  test('starts immediately when no daemon is running', async () => {
    const calls: string[] = []
    const result = await startForegroundDaemon(
      { port: 0, quiet: true, watchdog: false },
      {
        isRunning: async () => null,
        waitForExit: async () => {
          calls.push('wait')
          return true
        },
        start: async () => {
          calls.push('start')
          return { server: null as never, port: 3333, info: runningDaemon() }
        },
      },
    )
    expect(result.started).toBe(true)
    expect(calls).toEqual(['start'])
  })

  test('stands by for the running daemon, then takes over', async () => {
    const existing = runningDaemon()
    let waitForExitCalled = false
    let startPort: number | undefined
    const result = await startForegroundDaemon(
      { port: 0, quiet: true, watchdog: false },
      {
        isRunning: async () => existing,
        waitForExit: async () => {
          waitForExitCalled = true
          return true
        },
        start: async (options) => {
          startPort = options.port
          return {
            server: null as never,
            port: 3333,
            info: runningDaemon(5150),
          }
        },
      },
    )
    expect(result.started).toBe(true)
    expect(result.info?.pid).toBe(5150)
    expect(waitForExitCalled).toBe(true)
    expect(startPort).toBe(0)
  })

  test('takeover: false reports already-running without starting', async () => {
    const existing = runningDaemon()
    const result = await startForegroundDaemon(
      { port: 0, quiet: true, watchdog: false, takeover: false },
      {
        isRunning: async () => existing,
        waitForExit: async () => {
          throw new Error('must not wait in one-shot mode')
        },
        start: async () => {
          throw new Error('must not start in one-shot mode')
        },
      },
    )
    expect(result.started).toBe(false)
    expect(result.reason).toBe('already-running')
    expect(result.info?.pid).toBe(existing.pid)
  })

  test('standby timeout surfaces as not started', async () => {
    const result = await startForegroundDaemon(
      { quiet: true, watchdog: false },
      {
        isRunning: async () => runningDaemon(),
        waitForExit: async () => false,
        start: async () => {
          throw new Error('must not start after a standby timeout')
        },
      },
    )
    expect(result.started).toBe(false)
    expect(result.reason).toBe('standby-timeout')
  })

  test('a racing second start on a held lock exits cleanly in one-shot mode instead of throwing', async () => {
    const result = await startForegroundDaemon(
      { port: 0, quiet: true, watchdog: false, takeover: false },
      {
        isRunning: async () => null,
        waitForExit: async () => {
          throw new Error('must not wait in one-shot mode')
        },
        start: async () => {
          throw new DaemonAlreadyRunningError(process.pid)
        },
      },
    )
    expect(result.started).toBe(false)
    expect(result.reason).toBe('already-running')
  })

  test('a racing second start on a held lock stands by then retries instead of failing', async () => {
    let startCalls = 0
    let waitCalls = 0
    const result = await startForegroundDaemon(
      { port: 0, quiet: true, watchdog: false },
      {
        isRunning: async () => null,
        waitForExit: async () => {
          waitCalls++
          return true
        },
        start: async () => {
          startCalls++
          if (startCalls === 1) {
            throw new DaemonAlreadyRunningError(process.pid)
          }
          return {
            server: null as never,
            port: 3333,
            info: runningDaemon(6262),
          }
        },
      },
    )
    expect(result.started).toBe(true)
    expect(result.info?.pid).toBe(6262)
    expect(waitCalls).toBe(1)
    expect(startCalls).toBe(2)
  })

  test('a generic already-running error is handled the same way, not surfaced', async () => {
    const result = await startForegroundDaemon(
      { port: 0, quiet: true, watchdog: false, takeover: false },
      {
        isRunning: async () => null,
        start: async () => {
          throw new Error('Yomi daemon is already running (pid 123).')
        },
      },
    )
    expect(result.started).toBe(false)
    expect(result.reason).toBe('already-running')
  })

  test('a real foreground start serves /health on an ephemeral port', async () => {
    // The supervisor contract ends in a real daemon. YOMI_PORT must point at
    // a closed port: getRunningDaemon's default-port probe must never find
    // the machine's real daemon and send this test into a standby wait.
    process.env.YOMI_NO_KEYCHAIN = '1'
    process.env.YOMI_NO_UPDATE_CHECK = '1'
    const originalPort = process.env.YOMI_PORT
    process.env.YOMI_PORT = '59997'
    try {
      try {
        rmSync(daemonInfoPath())
      } catch {}
      try {
        rmSync(daemonLockPath())
      } catch {}
      const result = await startForegroundDaemon({
        port: 0,
        quiet: true,
        watchdog: false,
      })
      expect(result.started).toBe(true)
      try {
        const res = await fetch(`http://127.0.0.1:${result.info!.port}/health`)
        expect(res.status).toBe(200)
      } finally {
        result.server?.close()
        try {
          rmSync(daemonInfoPath())
        } catch {}
        try {
          rmSync(daemonLockPath())
        } catch {}
      }
    } finally {
      if (originalPort === undefined) {
        delete process.env.YOMI_PORT
      } else {
        process.env.YOMI_PORT = originalPort
      }
    }
  })
})
