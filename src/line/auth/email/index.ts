/**
 * LINE Email+Password Login — Orchestrator (loginV2, DESKTOPMAC).
 *
 * Why email login: the passwordless flow's phone-side prompt stopped being
 * delivered for third-party clients (issue #8), and the QR ForSecure flow's
 * final token exchange is rejected by the server for secondary-device
 * registrations (error 4 on every full human approval, observed live across
 * four runs). The reference implementation's maintainers recommend email
 * login for assistant-driven logins — it needs no push prompt, only the PIN
 * the user types on the primary phone, and the desktop identity is the
 * previously verified client type.
 *
 * Flow: getRSAKeyInfo → loginV2(credentials + e2eeData) → show PIN →
 *       /LF1 keychain metadata → confirmE2EELogin → loginV2(verifier) →
 *       authToken + certificate + keychain.
 *
 * The PIN is generated HERE, displayed by the CLI, and bound into e2eeData
 * (AES-ECB(SHA256(pin), our E2EE public key)) — the phone's entered PIN
 * must match it for the server to release the keychain.
 */

import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import crypto from 'node:crypto'
import nacl from 'tweetnacl'
import { sendRequest } from '../../client/transport.js'
import { LINE_APP_CONFIG } from '../../core/config.js'
import { computeSharedSecret } from '../../core/e2ee/crypto/crypto-primitives.js'
import { identityFor } from '../identity.js'
import type { LoginIdentity } from '../identity.js'
import { parseBinaryReply } from './steps.js'
import {
  aesEcbEncrypt,
  buildLoginMessage,
  confirmE2eeLogin,
  fetchE2eeKeychainMetadata,
  getRsaKeyInfo,
  loginV2Email,
  rsaEncryptLoginMessage,
} from './steps.js'

const DEFAULT_CONFIG = {
  ...LINE_APP_CONFIG,
  // The /api/v3* auth plane (getRSAKeyInfo, loginV2, confirmE2EELogin) is
  // served from the legy edge — ga2.line.naver.jp returns an empty body for
  // it (observed live), while the reference implementation uses legy for
  // every email-login call.
  emailHost: 'legy.line-apps.com',
}

/** How long /LF1 may be retried while the human enters the PIN. */
const KEYCHAIN_WAIT_ATTEMPTS = 15
const KEYCHAIN_WAIT_INTERVAL_MS = 10_000

/**
 * Handles the LINE email+password login flow for one matrix cell
 * (identity x 'email').
 * Emits events: pinCreated, loginComplete, error
 */
export class LineEmailLogin extends EventEmitter {
  public config: any
  public seq: number
  public identity: LoginIdentity
  public clientType: string
  public lineApp: string
  public userAgent: string

  constructor(config: { identity: LoginIdentity } & Record<string, any>) {
    super()
    this.config = { ...DEFAULT_CONFIG, ...config }
    this.seq = 1
    this.identity = config.identity
    const details = identityFor(config.identity)
    this.clientType = details.clientType
    this.lineApp = details.lineApp
    this.userAgent = details.userAgent
  }

  /**
   * Run the email+password login flow.
   *
   * @param email - LINE account email.
   * @param password - LINE account password (never logged).
   * @returns Login result shaped like the passwordless/QR result (same
   *   fields initializeFromLogin and initE2EE consume).
   */
  async login(email: string, password: string) {
    const ctx = {
      config: this.config,
      seq: this.seq,
      // The auth plane speaks TBinaryProtocol — POST the encoded call with
      // the reference client's header set and parse the binary reply here;
      // yomi's shared transport stays compact-only.
      sendBinary: async (data: Buffer, path: string) => {
        try {
          const response = await fetch(
            `https://${this.config.emailHost ?? this.config.host}${path}`,
            {
              method: 'POST',
              headers: {
                accept: 'application/x-thrift',
                'content-type': 'application/x-thrift',
                'user-agent': this.userAgent,
                'x-line-application': this.lineApp,
                'x-lal': 'ja_JP',
                'x-lpv': '1',
                'x-lhm': 'POST',
              },
              body: new Uint8Array(data),
              signal: AbortSignal.timeout(30_000),
            },
          )
          const buf = Buffer.from(await response.arrayBuffer())
          const parsed = parseBinaryReply(buf)
          return { ...parsed, statusCode: response.status }
        } catch (error: any) {
          return {
            error: 'binary_transport_failed',
            message: error?.message ?? String(error),
            statusCode: 0,
          }
        }
      },
      // The secondary identity's compact path rides the shared transport,
      // which already parses compact replies into the fields shape.
      sendCompact: (data: Buffer, path: string) =>
        sendRequest(
          this.config.emailHost ?? this.config.host,
          path,
          data,
          {
            'X-Line-Application': this.lineApp,
            'User-Agent': this.userAgent,
          },
          30_000,
          { logger: this.config?.startupFlowLogger || this.config?.logger },
        ),
      fetchJson: async (path: string, headers: Record<string, string>) => {
        const response = await fetch(
          `https://${this.config.emailHost ?? this.config.host}${path}`,
          {
            headers: {
            accept: 'application/json',
            'user-agent': this.userAgent,
            'x-line-application': this.lineApp,
            ...headers,
          },
        })
        const text = await response.text()
        try {
          return JSON.parse(text)
        } catch {
          throw new Error(
            `/LF1 returned non-JSON (status ${response.status}): ${text.slice(0, 200)}`,
          )
        }
      },
    }

    // Steps 3-5 run as the loginV2 (V3 token) sequence. V3 token issuance
    // ([20]) and the legacy "can't login" ([89]) are documented failure
    // modes of that method on every device type; the reference
    // implementation's escape hatch is the loginZ method — same wire
    // struct, legacy token, fixed PIN, fresh session.
    try {
      const seq = await this.loginV2Sequence(ctx, email, password)
      this.seq = ctx.seq
      const result = this.shapeResult(
        seq.tokenSource,
        seq.keychainMetadata,
        seq.secretKey,
        seq.publicKey,
      )
      this.emit('loginComplete', result)
      return result
    } catch (error: any) {
      // The message carries a step prefix ("loginV2 failed: [20] ...") —
      // match the code anywhere, not at the start.
      if (!/\[(20|89)\]/.test(error?.message ?? '')) throw error
      console.error(
        '[Yomi] V3 token issuance was refused — falling back to the loginZ method. A NEW PIN will be shown; enter it on your phone.',
      )
      const z = await this.runLoginZ(ctx, email, password)
      this.seq = ctx.seq
      const result = this.shapeResult(
        z.tokenSource,
        z.keychainMetadata,
        z.secretKey,
        z.publicKey,
      )
      this.emit('loginComplete', result)
      return result
    }
  }

  /**
   * The loginV2 (V3 token) sequence: RSA → credentials → PIN → keychain →
   * confirm → verifier-only loginV2.
   */
  private async loginV2Sequence(ctx: any, email: string, password: string) {
    const rsa = await getRsaKeyInfo(ctx)
    const pin = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0')
    const keyPair = nacl.box.keyPair()
    const secretKey = Buffer.from(keyPair.secretKey)
    const publicKey = Buffer.from(keyPair.publicKey)
    const e2eeData = aesEcbEncrypt(
      crypto.createHash('sha256').update(pin).digest(),
      publicKey,
    )
    const credentials = rsaEncryptLoginMessage(
      rsa.nvalue,
      rsa.evalue,
      buildLoginMessage(rsa.sessionKey, email, password),
    )

    const first = await loginV2Email(ctx, {
      loginType: 2,
      identity: this.identity,
      keynm: rsa.keynm,
      credentials,
      deviceName: this.clientType,
      e2eeData,
    })

    let tokenSource = first
    let keychainMetadata: any = null
    if (!first.authToken) {
      this.emit('pinCreated', pin)
      if (!first.verifier) {
        throw new Error(
          'loginV2 returned neither a token nor a verifier — cannot continue',
        )
      }
      keychainMetadata = await this.awaitKeychain(ctx, first.verifier)
      const e2eeLogin = await this.confirmWithKeychain(
        ctx,
        keychainMetadata,
        secretKey,
        first.verifier,
      )
      // The second call carries ONLY the verifier — re-sending
      // credentials/e2eeData fails V3 token issuance (error 20).
      tokenSource = await loginV2Email(ctx, {
        loginType: 1,
        identity: this.identity,
        deviceName: this.clientType,
        verifier: e2eeLogin,
      })
    }
    return { tokenSource, keychainMetadata, secretKey, publicKey }
  }

  /**
   * The loginZ (legacy token) fallback: identical struct, method name
   * "loginZ", a FIXED pincode, and the second call re-sends the full
   * credential set with the verifier — the shape CHRLINE ships for the
   * loginV2 [20]/[89] failure modes.
   */
  private async runLoginZ(ctx: any, email: string, password: string) {
    const pin = '202202'
    const rsa = await getRsaKeyInfo(ctx)
    const keyPair = nacl.box.keyPair()
    const secretKey = Buffer.from(keyPair.secretKey)
    const publicKey = Buffer.from(keyPair.publicKey)
    const e2eeData = aesEcbEncrypt(
      crypto.createHash('sha256').update(pin).digest(),
      publicKey,
    )
    const credentials = rsaEncryptLoginMessage(
      rsa.nvalue,
      rsa.evalue,
      buildLoginMessage(rsa.sessionKey, email, password),
    )

    const first = await loginV2Email(ctx, {
      loginType: 2,
      identity: this.identity,
      keynm: rsa.keynm,
      credentials,
      deviceName: this.clientType,
      e2eeData,
      methodName: 'loginZ',
    })
    this.emit('pinCreated', pin)
    let keychainMetadata: any = null
    let verifier = first.verifier
    if (!first.authToken) {
      if (!verifier) {
        throw new Error('loginZ returned neither a token nor a verifier')
      }
      keychainMetadata = await this.awaitKeychain(ctx, verifier)
      const e2eeLogin = await this.confirmWithKeychain(
        ctx,
        keychainMetadata,
        secretKey,
        verifier,
      )
      // loginZ's second call re-sends the full credential set (CHRLINE).
      const second = await loginV2Email(ctx, {
        loginType: 1,
        identity: this.identity,
        keynm: rsa.keynm,
        credentials,
        deviceName: this.clientType,
        verifier: e2eeLogin,
        e2eeData,
        methodName: 'loginZ',
      })
      return {
        tokenSource: second,
        keychainMetadata,
        secretKey,
        publicKey,
      }
    }
    return { tokenSource: first, keychainMetadata, secretKey, publicKey }
  }

  /** Poll /LF1 until the phone-side PIN verification releases the keychain. */
  private async awaitKeychain(ctx: any, verifier: string): Promise<any> {
    for (let i = 0; i < KEYCHAIN_WAIT_ATTEMPTS; i++) {
      try {
        return await fetchE2eeKeychainMetadata(ctx, verifier)
      } catch (error: any) {
        if (i === KEYCHAIN_WAIT_ATTEMPTS - 1) throw error
        await new Promise((resolve) =>
          setTimeout(resolve, KEYCHAIN_WAIT_INTERVAL_MS),
        )
      }
    }
    throw new Error('keychain metadata never arrived')
  }

  /**
   * Decrypt the keychain the phone encrypted to OUR public key, derive the
   * device secret, and confirm the E2EE registration.
   */
  private async confirmWithKeychain(
    ctx: any,
    metadata: any,
    secretKey: Buffer,
    verifier: string,
  ): Promise<string> {
    const serverPublicKey = Buffer.from(metadata.publicKey, 'base64')
    const encryptedKeyChain = Buffer.from(metadata.encryptedKeyChain, 'base64')
    const sharedSecret = computeSharedSecret(secretKey, serverPublicKey)
    const sha = (buf: Buffer): Buffer =>
      crypto.createHash('sha256').update(buf).digest()
    const full = sha(encryptedKeyChain)
    const half = Math.floor(full.length / 2)
    const xored = Buffer.alloc(half)
    for (let i = 0; i < half; i++) xored[i] = full[i] ^ full[half + i]
    // The device secret's AES key is SHA256(sharedSecret, "Key") — the same
    // "Key"-suffixed derivation the keychain decryption uses.
    const deviceAesKey = crypto
      .createHash('sha256')
      .update(sharedSecret)
      .update('Key')
      .digest()
    const deviceSecret = aesEcbEncrypt(deviceAesKey, xored)
    return confirmE2eeLogin(ctx, verifier, deviceSecret, this.identity)
  }

  /** Shape a login result for initializeFromLogin + initE2EE. */
  private shapeResult(
    tokenSource: any,
    keychainMetadata: any,
    secretKey: Buffer,
    publicKey: Buffer,
  ) {
    const tokenInfo: any = tokenSource.tokenInfo ?? {}
    // The keychain fields MUST be Buffers: initE2EE's ECDH takes raw bytes,
    // and the /LF1 JSON strings passed through verbatim once made tweetnacl
    // reject a 44-character base64 string as a public key ("wrong public
    // key length"). initE2EE reads the server key as "serverPublicKey";
    // /LF1 names it "publicKey" — normalize both here.
    const encryptedKeyChain = keychainMetadata
      ? Buffer.from(keychainMetadata.encryptedKeyChain, 'base64')
      : null
    const serverPublicKey = keychainMetadata
      ? Buffer.from(keychainMetadata.publicKey, 'base64')
      : null
    return {
      authToken: tokenSource.authToken ?? tokenInfo[1],
      refreshToken: tokenInfo[2] ?? null,
      certificate: tokenSource.certificate ?? null,
      // Field 10 of the loginV2 reply — initializeFromLogin's persistence
      // validation requires it.
      mid: tokenSource.mid ?? null,
      tokenIssueTimeEpochSec: Number(tokenInfo[3]) || null,
      durationUntilRefreshInSec: Number(tokenInfo[6]) || null,
      clientType: this.clientType,
      lineApp: this.lineApp,
      userAgent: this.userAgent,
      // The keychain travels with the session: initE2EE decrypts it with
      // this secret (the same shape the QR flow produces).
      secretKey,
      publicKey,
      e2eeInfo: keychainMetadata
        ? {
            ...keychainMetadata,
            encryptedKeyChain,
            serverPublicKey,
          }
        : null,
      e2eeKeyChain: encryptedKeyChain,
      nonce: null,
    }
  }
}
