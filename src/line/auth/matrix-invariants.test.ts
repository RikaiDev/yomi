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
        1: 'e4ef0081011a51f577fa0425dcab81336bfa5951a345c405c1d837e48400ed05',
        3: {
          1: 'eyJ0eXAiOiJKV1QiLCJhbGciOiJIUzI1NiJ9.accessToken',
          2: 'eyJ0eXAiOiJKV1QiLCJhbGciOiJIUzI1NiJ9.refreshToken',
          3: 1796818968,
          6: 1796818968,
        },
        4: 'uead1f6570fff933017809fce477e1f97',
        10: {
          encryptedKeyChain:
            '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',
          hashKeyChain: 'NP8qq25QVD5cKdpATbE0aQ==',
          keyId: '5655771',
          publicKey: 'fwWdptPp6BsdEQCoJ4X2cY8l/kAfdmBrcU/J8Jq8eAE=',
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
    expect(parsed.mid).toBe('uead1f6570fff933017809fce477e1f97')
    expect(parsed.e2eeInfo).not.toBeNull()
    expect(parsed.e2eeInfo.encryptedKeyChain).toContain('VwKzFOX6PKWpwgZc')
    expect(parsed.e2eeInfo.publicKey).toBe(
      'fwWdptPp6BsdEQCoJ4X2cY8l/kAfdmBrcU/J8Jq8eAE=',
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
