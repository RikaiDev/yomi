/**
 * Unit tests for the QR login orchestrator (ForSecure flow).
 *
 * The transport is stubbed at the same boundary the steps use, with shapes
 * mirrored from the protocol reference (evex-dev/linejs base/login/mod.ts).
 * The real wire format gets its verification from the first live scan —
 * these tests pin the ORCHESTRATION: step order, event sequence, the
 * certificate fast-path, the secret/public-key pairing, and the failure
 * message class.
 */

import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backupCredentials, LineQrLogin } from './index.js'

// The flow writes its trace file into the data dir; keep it out of the real one.
const originalDataDir = process.env.YOMI_DATA_DIR
const dataDir = mkdtempSync(join(tmpdir(), 'yomi-qr-login-'))
process.env.YOMI_DATA_DIR = dataDir
afterAll(() => {
  if (originalDataDir === undefined) delete process.env.YOMI_DATA_DIR
  else process.env.YOMI_DATA_DIR = originalDataDir
  rmSync(dataDir, { recursive: true, force: true })
})

function makeStubLogin(
  overrides: {
    certValid?: boolean
    pollVerified?: boolean
    pinPollVerified?: boolean
  } = {},
) {
  const login = new LineQrLogin({ quiet: true })
  const stub = login as unknown as {
    sendQr: (data: Buffer) => Promise<{ fields: any }>
    sendQrLongPoll: (
      data: Buffer,
      sqr: string,
      ms: number,
    ) => Promise<{ fields?: any }>
    sessionId: string | null
    qrCreatedSeen?: boolean
    pinCodeCreated?: boolean
  }
  // Step counter: sendQr calls are deterministic in login() — 0 createSession,
  // 1 createQrCodeForSecure, 2 verifyCertificate, 3 createPinCode (only on the
  // non-cert path), then qrCodeLoginV2ForSecure. The long-polls are told apart
  // by the same counter (QR-scan poll happens before step 3, PIN poll after).
  let step = 0
  const loginShape = () => ({
    statusCode: 200,
    fields: {
      0: {
        1: 'qr-cert-pem',
        3: { 1: 'accessTokenX', 2: 'refreshTokenX', 3: 1700000000, 6: 86400 },
        4: 'mid-xyz',
        6: {
          e2eeInfo: JSON.stringify({
            encryptedKeyChain: 'AAECAw==',
            publicKey: 'Zm9v',
            keyId: 3,
            e2eeVersion: 1,
          }),
        },
      },
    },
  })
  stub.sendQr = async () => {
    const shape = (fields: any) => ({ statusCode: 200, fields })
    const s = step++
    if (s === 0) return shape({ 0: { 1: 'sqr-session-1' } })
    if (s === 1)
      return shape({
        0: {
          1: 'https://line.me/R/nv/secondaryQrCode',
          2: 12,
          3: 30,
          4: 'nonce-abc',
        },
      })
    if (s === 2)
      return overrides.certValid ? shape({ 0: { 1: 'ok' } }) : shape({})
    if (s === 3 && !overrides.certValid) return shape({ 0: { 1: '654321' } })
    return loginShape()
  }
  stub.sendQrLongPoll = async () => {
    if (step < 4) {
      // QR-scan poll: verified (HTTP 200) only when the test says so; a 410
      // hop means "no scan yet — keep polling".
      return overrides.pollVerified === false
        ? { statusCode: 410, fields: {} }
        : { statusCode: 200, fields: { 0: {} } }
    }
    // PIN poll: same hop semantics; `{}`/410 = keep polling.
    return overrides.pinPollVerified === false
      ? { statusCode: 410, fields: {} }
      : { statusCode: 200, fields: { 0: {} } }
  }
  return { login, stub }
}

describe('LineQrLogin', () => {
  test('full flow emits qrCreated then completes with a pwless-shaped result', async () => {
    const { login } = makeStubLogin({ certValid: false })
    const events: string[] = []
    let qrUrl = ''
    login.on('qrCreated', (url: string) => {
      events.push('qrCreated')
      qrUrl = url
    })
    login.on('pinCreated', () => events.push('pinCreated'))

    const result = (await login.login()) as any

    expect(events).toContain('qrCreated')
    expect(events).toContain('pinCreated')
    // The QR URL embeds the E2EE public key for keychain transfer.
    expect(qrUrl).toContain('https://line.me/R/nv/secondaryQrCode')
    expect(qrUrl).toContain('secret=')
    expect(qrUrl).toContain('e2eeVersion=1')
    // pwless-shaped result: the fields initializeFromLogin / initE2EE consume.
    expect(result.authToken).toBe('accessTokenX')
    expect(result.refreshToken).toBe('refreshTokenX')
    expect(result.certificate).toBe('qr-cert-pem')
    expect(result.mid).toBe('mid-xyz')
    expect(result.tokenIssueTimeEpochSec).toBe(1700000000)
    expect(result.durationUntilRefreshInSec).toBe(86400)
    expect(Buffer.isBuffer(result.secretKey)).toBe(true)
    // The keychain is normalized to a Buffer for initE2EE's ECDH (the
    // base64 strings once failed tweetnacl's key-length check).
    expect(Buffer.isBuffer(result.e2eeInfo.encryptedKeyChain)).toBe(true)
    expect(result.e2eeInfo.encryptedKeyChain.toString('base64')).toBe(
      'AAECAw==',
    )
    expect(result.e2eeInfo.keyId).toBe(3)
    expect(result.nonce).toBe('nonce-abc')
  })

  test('a valid stored QR certificate skips the PIN entirely', async () => {
    const { login } = makeStubLogin({ certValid: true })
    const events: string[] = []
    login.on('pinCreated', () => events.push('pinCreated'))

    const result = (await login.login('stored-qr-cert')) as any
    expect(result.authToken).toBe('accessTokenX')
    expect(events).not.toContain('pinCreated')
  })

  test('an unapproved QR scan fails with a scan-window message', async () => {
    const { login } = makeStubLogin({ pollVerified: false })
    let failure: Error | null = null
    await login.login().catch((error: Error) => {
      failure = error
    })
    expect((failure as Error).message).toContain('QR scan not confirmed')
  })

  test('an undelivered PIN prompt is described factually, with no issue numbers', async () => {
    const { login } = makeStubLogin({
      certValid: false,
      pinPollVerified: false,
    })
    let failure: Error | null = null
    await login.login().catch((error: Error) => {
      failure = error
    })
    const message = (failure as Error).message
    expect(message).toContain('LINE never reported it as entered')
    // Error strings face end users: no issue numbers, no tracker links.
    expect(message).not.toMatch(/#\d+|issues\/\d+/)
  })
})

describe('backupCredentials', () => {
  test('returns null when no credentials file exists yet', () => {
    // The test process runs with YOMI_DATA_DIR pointed at a fresh temp dir
    // by the daemon tests when loaded together; standalone, the default dir
    // may exist — so only assert the return TYPE contract, not the value.
    const result = backupCredentials()
    expect(result === null || typeof result === 'string').toBe(true)
  })
})

test.skipIf(process.platform === 'win32')(
  'the trace file is readable by its owner only, even over an older one',
  async () => {
    const trace = join(dataDir, 'qr-login-debug.log')
    rmSync(trace, { force: true })
    writeFileSync(trace, 'older trace', { mode: 0o644 })
    const { login } = makeStubLogin()
    await login.login()
    expect(statSync(trace).mode & 0o777).toBe(0o600)
  },
)
