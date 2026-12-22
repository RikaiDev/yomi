/**
 * LINE QR Login — Orchestrator (ForSecure flow, LINE 26+).
 *
 * Flow:
 *   1. createSession → authSessionId
 *   2. createQrCodeForSecure → callbackUrl + polling params + nonce
 *   3. QR secret (NaCl keypair) → public key appended to the callback URL, so
 *      the primary device encrypts its E2EE keychain into the login result
 *   4. (user scans the QR on the phone and approves)
 *   5. checkQrCodeVerified → verifyCertificate | createPinCode +
 *      checkPinCodeVerified
 *   6. qrCodeLoginV2ForSecure (echoes the nonce) → token + certificate + mid
 *      + e2eeInfo
 *
 * Why QR exists: the passwordless (secpwless) flow's phone-side prompt
 * stopped being delivered for third-party clients (issue #8), and the
 * passwordless endpoint is desktop-only, so a QR-registered session can
 * also occupy a non-desktop client slot that does not collide with the
 * official LINE desktop app (issue #6). The flow registers as
 * the cell's identity (see ../identity.ts) —
 * and the identity is persisted with the session so every restore
 * presents the type the token was issued to.
 *
 * E2EE: the QR secret IS the login secret — the same shape the passwordless
 * flow produces (secretKey + e2eeInfo{encryptedKeyChain, serverPublicKey}),
 * so the existing initE2EE bootstrap decrypts and imports the keychain
 * unchanged. Reference for the key transfer: evex-dev/linejs e2ee module
 * (createSqrSecret / decodeE2EEKeyV1 — sharedKey → SHA-256 "Key"/"IV" →
 * AES-256-CBC), which Yomi's core decryptKeyChain already implements.
 */

import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import { copyFileSync, existsSync, rmSync } from 'node:fs'
import nacl from 'tweetnacl'
import { yomiDataPath } from '../../../util/data-dir.js'
import { sendRequest } from '../../client/transport.js'
import { LINE_APP_CONFIG } from '../../core/config.js'
import type { LoginIdentity } from '../identity.js'
import { identityFor } from '../identity.js'
import {
  checkPinCodeVerifiedQr,
  checkQrCodeVerifiedQr,
  createPinCodeQr,
  createQrCodeForSecureQr,
  createSessionQr,
  qrCodeLoginV2ForSecureQr,
  verifyCertificateQr,
} from './steps.js'

/**
 * Resolve a data-dir file path — the QR flow needs it for the credentials
 * backup (the same store the CredentialStore persists to).
 */
function dataFilePath(name: string): string {
  return yomiDataPath(name)
}

/**
 * Back up the current credentials file before a new login overwrites it.
 *
 * A QR login REPLACES the persisted session (new token, possibly a new
 * client type). The backup is the rollback path: restoring the backup file
 * and restarting returns the previous session — which still works when the
 * new login used a non-colliding client type (see issue #6).
 */
export function backupCredentials(): string | null {
  const path = dataFilePath('line-credentials.json')
  if (!existsSync(path)) return null
  const backup = `${path}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`
  copyFileSync(path, backup)
  return backup
}

const QR_POLL_TIMEOUT_MS = 65_000

const DEFAULT_CONFIG = {
  ...LINE_APP_CONFIG,
  // The reference implementation runs the whole /acct plane (createSession,
  // createQrCodeForSecure, the long-polls, and the final exchange) on the
  // legy edge — every QR failure so far happened on ga2.line.naver.jp, and
  // the email flow only started completing after the same switch. legy is
  // untested for QR: this is the differential under test.
  host: 'legy.line-apps.com',
  pollTimeout: QR_POLL_TIMEOUT_MS,
}

/**
 * Handles the LINE QR login flow.
 * Emits events: session, qrCreated, pinCreated, loginComplete, error
 */
export class LineQrLogin extends EventEmitter {
  public config: any
  public sessionId: string | null
  public secretKey: Buffer | null
  public publicKey: Buffer | null
  public aborted: boolean
  public seq: number
  /** Secondary identity presented for the whole flow and persisted (issue #6). */
  public identity: LoginIdentity
  public clientType: string
  public lineApp: string
  public userAgent: string

  constructor(config: { identity?: LoginIdentity } & Record<string, any> = {}) {
    super()
    // One trace file per login run. Removing it, rather than truncating, lets
    // the first trace line create it again with owner-only permissions.
    try {
      rmSync(dataFilePath('qr-login-debug.log'), { force: true })
    } catch {
      // The debug log is diagnostic only; never block the flow on it.
    }
    this.config = { ...DEFAULT_CONFIG, ...config }
    this.sessionId = null
    this.secretKey = null
    this.publicKey = null
    this.aborted = false
    this.seq = 1
    // The matrix cell's identity decides the presented device type; the
    // details (headers, client type) come from the shared identity module.
    const identity = this.config.identity ?? 'primary'
    this.identity = identity
    const details = identityFor(identity)
    this.lineApp = details.lineApp
    this.userAgent = details.userAgent
    this.clientType = details.clientType
  }

  /** Abort the login process. */
  abort(): void {
    this.aborted = true
    this.emit('abort')
  }

  /**
   * Run the full QR login flow, retrying with a FRESH session when the QR
   * expires mid-interaction.
   *
   * The server's QR validity is shorter than a human's natural scan →
   * approve → PIN pacing (observed live: the final token exchange rejected
   * with code 100 "QR expired" after the human had already approved on the
   * phone). The official desktop app handles this by refreshing the QR
   * display; here the whole flow re-runs with a fresh session and a fresh
   * QR — the human simply scans the newest one. Bounded at 3 attempts.
   *
   * @param savedQrCert - Previously saved QR certificate for skip-PIN
   * @returns Login result shaped like the passwordless result (same
   *   fields the service's initializeFromLogin and initE2EE consume).
   */
  async login(savedQrCert?: string) {
    const MAX_ATTEMPTS = 3
    let lastError: Error | null = null
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        return await this.attemptLogin(savedQrCert)
      } catch (error: any) {
        lastError = error
        const message = error?.message ?? String(error)
        // Any server-rejected final call ([code] prefix from the error-reply
        // parse) means THIS QR lifecycle is dead — the server's own message
        // says "update the QR code and try again". A fresh session + a fresh
        // QR is the retry; the human re-scans the newest one.
        const retryable = /^\[\d+\]/.test(message)
        if (!retryable || attempt === MAX_ATTEMPTS) throw error
        this.emit('qrExpired', { attempt, message })
      }
    }
    throw lastError ?? new Error('QR login failed')
  }

  /**
   * One QR lifecycle: session → QR → scan → approve → PIN → token exchange.
   *
   * @param savedQrCert - Previously saved QR certificate for skip-PIN
   * @returns Login result shaped like the passwordless result.
   */
  private async attemptLogin(savedQrCert?: string) {
    this.aborted = false

    // Step 1: Session
    this.sessionId = await createSessionQr(this as any)
    this.emit('session', this.sessionId)

    // Step 2: QR code + E2EE secret
    const { callbackUrl, maxCount, intervalSec, nonce } =
      await createQrCodeForSecureQr(this as any, this.sessionId)
    const keyPair = nacl.box.keyPair()
    this.secretKey = Buffer.from(keyPair.secretKey)
    this.publicKey = Buffer.from(keyPair.publicKey)
    const secretParam = encodeURIComponent(this.publicKey.toString('base64'))
    const qrUrl = `${callbackUrl}?secret=${secretParam}&e2eeVersion=1`
    this.emit('qrCreated', qrUrl)

    // Step 3: Wait for scan + approval
    if (
      !(await checkQrCodeVerifiedQr(
        this as any,
        this.sessionId,
        maxCount,
        intervalSec,
      ))
    ) {
      throw new Error('QR scan not confirmed within the polling window')
    }

    // Step 4: Certificate fast-path, else PIN.
    //
    // `verifyCertificate` is a MANDATORY protocol step, not an optional
    // shortcut: the server requires it (success OR its error reply) to
    // advance the session into the state where `createPinCode` is legal.
    // Skipping it makes createPinCode fail with the QR-expired error even
    // seconds after the scan (observed live). With a stored certificate the
    // call succeeds and skips the PIN; without one the expected error reply
    // moves the flow to the PIN path — exactly the reference behaviour.
    let pinVerified = true
    try {
      pinVerified = await verifyCertificateQr(
        this as any,
        this.sessionId,
        savedQrCert || '',
      )
    } catch {
      pinVerified = false
    }
    if (!pinVerified) {
      const pin = await createPinCodeQr(this as any, this.sessionId)
      this.emit('pinCreated', pin)
      if (
        !(await checkPinCodeVerifiedQr(
          this as any,
          this.sessionId,
          maxCount,
          intervalSec,
        ))
      ) {
        // Same failure class as the passwordless flow's undelivered prompt —
        // say what happened instead of implying user error.
        throw new Error(
          'The PIN was issued, but LINE never reported it as entered. ' +
            'If no PIN prompt appeared on your primary phone, LINE did not ' +
            'deliver the prompt (a LINE-side change) — retrying will ' +
            'likely fail the same way.',
        )
      }
      this.emit('pinVerified')
    }

    // Step 5: Complete
    const qrResult = await qrCodeLoginV2ForSecureQr(
      this as any,
      this.sessionId,
      nonce,
    )

    const result = {
      authToken: qrResult.accessToken,
      refreshToken: qrResult.refreshToken,
      certificate: qrResult.certificate,
      mid: qrResult.mid,
      tokenIssueTimeEpochSec: qrResult.tokenIssueTimeEpochSec,
      durationUntilRefreshInSec: qrResult.durationUntilRefreshInSec,
      // The registered identity travels with the session: persisted at
      // login, re-presented by every restore.
      clientType: this.clientType,
      lineApp: this.lineApp,
      userAgent: this.userAgent,
      // The QR secret plays the login-secret role: initE2EE derives the
      // keychain decryption key from it (sharedKey with
      // e2eeInfo.serverPublicKey — the public key we put in the QR URL).
      secretKey: this.secretKey,
      publicKey: this.publicKey,
      // The keychain fields MUST be Buffers for initE2EE's ECDH — the
      // base64 strings made tweetnacl reject the key length.
      e2eeInfo: qrResult.e2eeInfo
        ? {
            ...qrResult.e2eeInfo,
            encryptedKeyChain: Buffer.from(
              qrResult.e2eeInfo.encryptedKeyChain,
              'base64',
            ),
            serverPublicKey: Buffer.from(qrResult.e2eeInfo.publicKey, 'base64'),
          }
        : null,
      e2eeKeyChain: qrResult.e2eeInfo
        ? Buffer.from(qrResult.e2eeInfo.encryptedKeyChain, 'base64')
        : null,
      nonce,
    }

    this.emit('loginComplete', result)
    return result
  }

  // ─── Transport (used by steps via QrContext interface) ─────

  /**
   * Send a QR request to the login plane.
   */
  sendQr(data: Buffer | Uint8Array) {
    return sendRequest(
      this.config.host,
      this.config.qrPath,
      data,
      // Secondary identity headers — extraHeaders spread after the static
      // defaults in transport.ts, so these win for the whole QR flow.
      {
        'X-Line-Application': this.lineApp,
        'User-Agent': this.userAgent,
      },
      30_000,
      {
        logger: this.config?.startupFlowLogger || this.config?.logger,
      },
    )
  }

  /**
   * Send a QR long-poll. The auth session id rides `x-line-access`, the
   * server holds the hop for `x-lst` milliseconds.
   */
  sendQrLongPoll(data: Buffer | Uint8Array, sqr: string, intervalMs: number) {
    return sendRequest(
      this.config.host,
      this.config.qrLongPollPath,
      data,
      {
        'X-Line-Access': sqr,
        'x-lst': String(intervalMs),
        'X-Line-Application': this.lineApp,
        'User-Agent': this.userAgent,
      },
      intervalMs + 5000,
      { logger: this.config?.startupFlowLogger || this.config?.logger },
    )
  }
}
