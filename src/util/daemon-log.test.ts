/**
 * Unit tests for daemon stderr capture and rotation.
 */

import { afterAll, describe, expect, test } from 'bun:test'
import {
  closeSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DAEMON_LOG_MAX_BYTES, openDaemonStderr } from './daemon-log.js'
import { yomiDataPath } from './data-dir.js'

describe('openDaemonStderr', () => {
  const originalDataDir = process.env.YOMI_DATA_DIR
  const dataDir = mkdtempSync(join(tmpdir(), 'yomi-daemon-log-'))
  process.env.YOMI_DATA_DIR = dataDir

  afterAll(() => {
    if (originalDataDir === undefined) {
      delete process.env.YOMI_DATA_DIR
    } else {
      process.env.YOMI_DATA_DIR = originalDataDir
    }
    rmSync(dataDir, { recursive: true, force: true })
  })

  test('opens an append fd and creates the log inside the data dir', () => {
    const fd = openDaemonStderr()
    expect(typeof fd).toBe('number')
    try {
      expect(existsSync(yomiDataPath('daemon.log'))).toBe(true)
    } finally {
      if (typeof fd === 'number') closeSync(fd)
    }
  })

  test('rotates an oversized log to .1 and starts a fresh file', () => {
    const logPath = yomiDataPath('daemon.log')
    writeFileSync(logPath, 'x'.repeat(64), 'utf8')
    const fd = openDaemonStderr({ maxBytes: 32 })
    try {
      expect(existsSync(`${logPath}.1`)).toBe(true)
      expect(readFileSync(`${logPath}.1`, 'utf8')).toBe('x'.repeat(64))
      expect(readFileSync(logPath, 'utf8')).toBe('')
    } finally {
      if (typeof fd === 'number') closeSync(fd)
    }
  })

  test('default cap is generous enough for days of chatter', () => {
    expect(DAEMON_LOG_MAX_BYTES).toBeGreaterThan(1024 * 1024)
  })
})
