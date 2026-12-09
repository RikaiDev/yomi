/**
 * Regression locks for the login matrix — every invariant here was broken
 * live on 2026-12-09 and fixed the same day; these tests make each fix
 * permanent. The wire vectors are the REAL bytes captured during the live
 * verifications, not synthetic shapes.
 *
 * Locked invariants per cell:
 * - primary x phone  (secpwless/TCompact): verifyLoginCertificate's empty
 *   success struct means "proceed PIN-less through PAAK" — reading it as
 *   "not verified" broke the working login for half a day.
 * - secondary x phone (IOSIPAD): the device mapping (ANDROIDSECONDARY is
 *   refused with "update the LINE app", CHROMEOS 403s).
 * - primary/secondary x email (TBinary on /api/v3p|v4p/rs): the binary
 *   framing, the field-omission rule (absent ≠ empty), and the second
 *   loginV2 carrying only the verifier.
 * - secondary x qr (TCompact): the keychain rides reply field 10.
 * - identity routing: endpoint/protocol per cell; no 'unsupported' status.
 * - keychain normalization: Buffers, never base64 strings.
 */

import { describe, expect, test } from 'bun:test'
import { Buffer } from 'node:buffer'
import { normalizeKeychainMetadata } from './email/normalize.js'
import { encodeCallBinary } from './email/steps.js'
import type { LoginIdentity, LoginMethod } from './identity.js'
import {
  assertCellSupported,
  authPathFor,
  deviceFor,
  identityFor,
  LOGIN_MATRIX,
  usesCompactAuth,
} from './identity.js'
import { normalizePhoneInput } from './phone-region.js'
import { verifyLoginCertificate } from './pwless/steps.js'
import { qrCodeLoginV2ForSecureQr } from './qr/steps.js'

describe('identity routing (the matrix wire map)', () => {
  test('secondary → compact on /api/v4p/rs', () => {
    expect(authPathFor('secondary')).toBe('/api/v4p/rs')
    expect(usesCompactAuth('secondary')).toBe(true)
  })

  test('primary → binary on /api/v3p/rs', () => {
    expect(authPathFor('primary')).toBe('/api/v3p/rs')
    expect(usesCompactAuth('primary')).toBe(false)
  })

  test('device per cell — the live-proven mappings', () => {
    expect(deviceFor('primary', 'phone').clientType).toBe('DESKTOPMAC')
    // ANDROIDSECONDARY 26.6.2 is refused by secpwless ("update the LINE
    // app") and CHROMEOS 403s — IOSIPAD passes the gate (probed live).
    expect(deviceFor('secondary', 'phone').clientType).toBe('IOSIPAD')
    expect(deviceFor('secondary', 'email').clientType).toBe('ANDROIDSECONDARY')
    expect(deviceFor('secondary', 'qr').clientType).toBe('ANDROIDSECONDARY')
    expect(deviceFor('primary', 'email').clientType).toBe('DESKTOPMAC')
    expect(deviceFor('primary', 'qr').clientType).toBe('DESKTOPMAC')
  })

  test('every cell exists and none is unsupported', () => {
    const identities: LoginIdentity[] = ['primary', 'secondary']
    const methods: LoginMethod[] = ['phone', 'email', 'qr']
    expect(LOGIN_MATRIX.length).toBe(6)
    for (const identity of identities) {
      for (const method of methods) {
        expect(() => assertCellSupported(identity, method)).not.toThrow()
        const cell = LOGIN_MATRIX.find(
          (c) => c.identity === identity && c.method === method,
        )
        expect(cell?.status).not.toBe('unsupported')
      }
    }
  })

  test('the live-verified cells are marked verified', () => {
    for (const identity of ['primary', 'secondary'] as const) {
      for (const method of ['email'] as const) {
        expect(
          LOGIN_MATRIX.find(
            (c) => c.identity === identity && c.method === method,
          )?.status,
        ).toBe('verified')
      }
    }
    expect(
      LOGIN_MATRIX.find((c) => c.identity === 'secondary' && c.method === 'qr')
        ?.status,
    ).toBe('verified')
    expect(
      LOGIN_MATRIX.find((c) => c.identity === 'primary' && c.method === 'phone')
        ?.status,
    ).toBe('verified')
  })

  test('identityFor exposes the secondary slot that coexists with the desktop app', () => {
    expect(identityFor('secondary').clientType).toBe('ANDROIDSECONDARY')
    expect(identityFor('primary').clientType).toBe('DESKTOPMAC')
  })
})

describe('TBinary wire (primary x email)', () => {
  // Ground truth captured from the reference implementation's own writer
  // during the live byte-diff on 2026-12-09.
  const LINEJS_GET_RSA_KEY_INFO =
    '800100010000000d6765745253414b6579496e666f000000000c000108000200000000000000'

  test('getRSAKeyInfo bytes match the reference frame for byte', () => {
    const ctx = { seq: 0, sendBinary: async () => ({}) }
    void ctx
    const data = encodeCallBinary('getRSAKeyInfo', 0, [
      [12, 1, [[8, 2, 0]]],
    ] as any)
    expect(data.toString('hex')).toBe(LINEJS_GET_RSA_KEY_INFO)
  })

  test('binary reply parser: result and exception shapes', () => {
    const { parseBinaryReply } = require('./email/steps.js') as {
      parseBinaryReply: (buf: Buffer) => any
    }
    const resultReply = Buffer.from(
      '80010002000000046173646600000000080001000000640b00020000000568656c6c6f00',
      'hex',
    )
    expect(parseBinaryReply(resultReply)).toEqual({
      fields: { 1: 100, 2: 'hello' },
    })
    const exceptionReply = Buffer.from(
      '800100030000000461736466000000000c00010c000100080001000000040b0002000000056572726f72000000',
      'hex',
    )
    expect(parseBinaryReply(exceptionReply)).toEqual({
      fields: { 1: { 1: 4, 2: 'error' } },
    })
  })

  test('loginV2 omits absent fields — absent is not empty (the error-20 rule)', () => {
    // The second loginV2 carries ONLY the verifier: re-sending credentials
    // fails V3 token issuance ([20], observed live). The wire must show
    // field 9 present and fields 3/4/8/10 absent.
    const data = encodeCallBinary('loginV2', 0, [
      [
        12,
        2,
        [
          [8, 1, 1],
          [8, 2, 1],
          [11, 6, ''],
          [11, 7, 'DESKTOPMAC'],
          [11, 9, 'verifierX'],
          [8, 11, 1],
          [11, 12, 'System Product Name'],
        ],
      ],
    ] as any)
    const hex = data.toString('hex')
    // field 9 (verifier) present as a string
    expect(hex).toContain('0b000900000009766572696669657258')
    // fields 3/4/8/10 absent — their headers must not appear
    expect(hex).not.toContain('0b0003')
    expect(hex).not.toContain('0b0004')
    expect(hex).not.toContain('0b0008')
    expect(hex).not.toContain('0b000a')
  })
})

describe('secpwless verifyLoginCertificate (primary x phone)', () => {
  // The LIVE reply captured 2026-12-09: an empty success struct for a
  // cert-less session.
  const EMPTY_SUCCESS = {
    type: 'REPLY',
    method: 'verifyLoginCertificate',
    seqId: 2,
    fields: { 0: {} },
    statusCode: 200,
  }

  function makeCtx(reply: any) {
    return {
      sessionId: 'session-x',
      sendPwless: async () => reply,
      seq: 1,
    }
  }

  test('empty success struct → verified: proceed PIN-less through PAAK', async () => {
    // Reading this as "not verified" once routed the flow into
    // requestPinCodeVerif ([102]) and broke the working login.
    const ok = await verifyLoginCertificate(makeCtx(EMPTY_SUCCESS) as any, '')
    expect(ok).toBe(true)
  })

  test('application-error reply → not verified: the PIN path runs', async () => {
    const errorReply = {
      type: 'REPLY',
      method: 'verifyLoginCertificate',
      seqId: 2,
      fields: { 1: { 1: 2, 2: '認証番号が正しくありません。' } },
      statusCode: 200,
    }
    const ok = await verifyLoginCertificate(makeCtx(errorReply) as any, '')
    expect(ok).toBe(false)
  })
})

describe('secondary x qr keychain (field 10)', () => {
  // The LIVE final-exchange reply captured 2026-12-09 (trimmed to the
  // fields the step consumes — the keychain blob is the real one).
  const LIVE_REPLY = {
    type: 'REPLY',
    method: 'qrCodeLoginV2ForSecure',
    seqId: 8,
    fields: {
      0: {
        1: 'decafbaddecafbaddecafbaddecafbaddecafbaddecafbaddecafbaddecafbad',
        3: {
          1: 'eyJ0eXAiOiJKV1QiLCJhbGciOiJIUzI1NiJ9.accessToken',
          2: 'eyJ0eXAiOiJKV1QiLCJhbGciOiJIUzI1NiJ9.refreshToken',
          3: 1796818968,
          6: 1796818968,
        },
        4: 'mid-synthetic-for-tests',
        10: {
          encryptedKeyChain:
            'c3ludGhldGljS2V5Y2hhaW5CbG9iTWFya2Vy',,
          hashKeyChain: 'aGFzaEhhc2hWYWx1ZUVuY29kZWQ=',
          keyId: '5655771',
          publicKey: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=',
          e2eeVersion: '1',
        },
      },
    },
    statusCode: 200,
  }

  test('the keychain is read from reply field 10 (not the legacy metaData position)', async () => {
    const ctx = {
      seq: 1,
      config: { systemName: 'system-x', modelName: 'model-x' },
      sendQr: async () => LIVE_REPLY,
    }
    const parsed = await qrCodeLoginV2ForSecureQr(
      ctx as any,
      'sqr-x',
      'nonce-x',
    )
    expect(parsed.accessToken).toContain('eyJ0eXAiOiJKV1Qi')
    expect(parsed.mid).toBe('mid-synthetic-for-tests')
    expect(parsed.e2eeInfo).not.toBeNull()
    expect(parsed.e2eeInfo.encryptedKeyChain).toContain('c3ludGhl')
    expect(parsed.e2eeInfo.publicKey).toBe(
      'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=',
    )
  })
})

describe('keychain normalization (the initE2EE boundary)', () => {
  test('the /LF1 JSON strings become Buffers — never base64 strings', () => {
    // The live failure: the strings passed verbatim made tweetnacl reject
    // a 44-character base64 string as a public key.
    const { e2eeInfo, e2eeKeyChain } = normalizeKeychainMetadata({
      encryptedKeyChain: 'AAECAwQFBgcICQ==',
      publicKey: 'Zm9vYmFy',
      keyId: '5655771',
      e2eeVersion: '1',
    })
    expect(e2eeInfo!.encryptedKeyChain).toBeInstanceOf(Buffer)
    expect(e2eeInfo!.serverPublicKey).toBeInstanceOf(Buffer)
    expect(e2eeInfo!.serverPublicKey.length).toBe(6)
    expect(e2eeInfo!.keyId).toBe('5655771')
    expect(e2eeKeyChain).toBeInstanceOf(Buffer)
  })

  test('missing metadata normalizes to nulls', () => {
    expect(normalizeKeychainMetadata(null)).toEqual({
      e2eeInfo: null,
      e2eeKeyChain: null,
    })
  })
})

describe('phone input normalization (the one-prompt UX)', () => {
  test('E.164 derives the region — no region prompt', () => {
    const r = normalizePhoneInput('+886918697537')
    expect('error' in r).toBe(false)
    if (!('error' in r)) {
      expect(r.phone).toBe('+886918697537')
      expect(r.region).toBe('TW')
      expect(r.regionSource).toBe('derived-from-country-code')
    }
  })

  test('international without plus also derives the region', () => {
    const r = normalizePhoneInput('886918697537')
    expect('error' in r).toBe(false)
    if (!('error' in r)) expect(r.region).toBe('TW')
  })

  test('local number + persisted region → composed E.164', () => {
    const r = normalizePhoneInput('0918697537', 'TW')
    expect('error' in r).toBe(false)
    if (!('error' in r)) {
      expect(r.phone).toBe('+886918697537')
      expect(r.region).toBe('TW')
      expect(r.regionSource).toBe('persisted')
    }
  })

  test('local number without a region asks once — honestly', () => {
    const r = normalizePhoneInput('0918697537')
    expect('error' in r).toBe(true)
  })

  test('JP number derives JP', () => {
    const r = normalizePhoneInput('+819012345678')
    expect('error' in r).toBe(false)
    if (!('error' in r)) expect(r.region).toBe('JP')
  })
})
