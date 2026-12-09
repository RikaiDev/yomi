/**
 * LINE QR Login Protocol Steps (ForSecure flow, LINE 26+).
 *
 * Flow: createSession → createQrCodeForSecure → (user scans + approves) →
 *       verifyCertificate | createPinCode+checkPinCodeVerified →
 *       qrCodeLoginV2ForSecure
 *
 * Field layouts mirror the reference implementation (evex-dev/linejs
 * base/login/mod.ts, schema sourced from LINE Android 26.6.2 smali) adapted
 * to Yomi's Thrift framing. The legacy `createQrCode` RPC still exists but
 * the server marks its sessions immediately expired — only the ForSecure
 * variants issue live QR sessions.
 *
 * The long-poll paths reuse /acct/lp/lgn/sq/v1, whose `410 + empty body`
 * expiry the transport already classifies as expected (see
 * transport.ts isExpectedHttpStatus).
 */

import { appendFileSync } from 'node:fs'
import {
  boolField,
  encodeCallMessage,
  stringField,
  structField,
} from '../../core/thrift/index.js'
import type { ThriftFieldTuple } from '../../core/thrift/types.js'
import { yomiDataPath } from '../../../util/data-dir.js'

/** Default long-poll hops when the server does not specify them. */
export const QR_POLL_MAX_COUNT = 12

/** Default long-poll hold per hop in seconds (server value wins when sent). */
export const QR_POLL_INTERVAL_SEC = 30

/** Read one nested field out of a decoded response (yomi decoder shape). */
function readField(
  result: { fields?: unknown; error?: unknown } | null,
  id: number,
): any {
  const fields = result?.fields as Record<string, any> | undefined
  return fields?.[0]?.[id] ?? fields?.[id]
}

/**
 * Detect a Thrift application-error reply.
 *
 * Error replies ride field 1 as an exception struct (`{1: code, 2: message}`)
 * with HTTP 200 — confirmed by a probe against the live server (the probe's
 * createQrCodeForSecure came back as an error reply of exactly this shape,
 * code 100 with a transient server-error message). A success reply carries
 * the result struct at field 0 instead, so the two are told apart by where
 * the payload sits.
 */
function replyError(result: any): { code: number; message: string } | null {
  const fields = result?.fields as Record<string, any> | undefined
  const exception = fields?.[1]
  const code = exception?.[1]
  const message = exception?.[2]
  if (
    typeof code === 'number' &&
    Number.isFinite(code) &&
    typeof message === 'string'
  ) {
    return { code, message }
  }
  return null
}

/**
 * Step-level wire dump: one timestamped line per protocol call. The QR flow
 * can fail in the session's server-side state, so every call's raw reply and
 * its time are needed to see the exact ordering of poll hops, PIN creation,
 * and the final exchange.
 */
function dbg(label: string, result: unknown, statusCode?: unknown): void {
  const now = new Date()
  const line =
    `[${now.toISOString()}] ${label} status=${statusCode ?? '-'} ` +
    `raw=${JSON.stringify(result)}`
  console.error(
    `[QR-DEBUG] ${label} t=${now.toISOString().slice(11, 23)} ` +
      `status=${statusCode ?? '-'} raw=${JSON.stringify(result)}`,
  )
  // The trace must survive the process: a CLI login run in the user's own
  // terminal cannot be pasted back reliably, so every wire record also lands
  // in the data dir where support tooling can read it.
  try {
    appendFileSync(yomiDataPath('qr-login-debug.log'), line + '\n')
  } catch {
    // Logging must never break the login flow.
  }
}

/**
 * Step 1: Create a QR login session.
 *
 * @returns authSessionId echoed by every later step.
 */
export async function createSessionQr(ctx: any): Promise<string> {
  const data = encodeCallMessage('createSession', ctx.seq++, [])
  const result = await ctx.sendQr(data)
  const err = replyError(result)
  if (err) {
    throw new Error(`createSession (qr) failed: [${err.code}] ${err.message}`)
  }
  const sqr = readField(result, 1)
  if (!sqr) {
    throw new Error(`createSession (qr) failed: ${JSON.stringify(result)}`)
  }
  return sqr
}

/**
 * Step 2: Create the ForSecure QR code.
 *
 * @returns callbackUrl, longPollingMaxCount, longPollingIntervalSec, nonce —
 *   per CreateQrCodeForSecureResponse (oc4.i, LINE Android 26.6.2).
 */
export async function createQrCodeForSecureQr(
  ctx: any,
  sqr: string,
): Promise<{
  callbackUrl: string
  maxCount: number
  intervalSec: number
  nonce: string
}> {
  const fields: ThriftFieldTuple[] = [structField(1, [stringField(1, sqr)])]
  const data = encodeCallMessage('createQrCodeForSecure', ctx.seq++, fields)
  const result = await ctx.sendQr(data)
  console.error(
    '[QR-DEBUG] createQrCodeForSecure raw:',
    JSON.stringify(result, (_k, v) => (typeof v === 'bigint' ? String(v) : v)),
  )
  const err = replyError(result)
  if (err) {
    throw new Error(
      `createQrCodeForSecure failed: [${err.code}] ${err.message}`,
    )
  }
  const callbackUrl = readField(result, 1)
  if (!callbackUrl || typeof callbackUrl !== 'string') {
    throw new Error(`createQrCodeForSecure failed: ${JSON.stringify(result)}`)
  }
  // Generous fallbacks when the server omits the polling parameters.
  return {
    callbackUrl,
    maxCount: Number(readField(result, 2)) || QR_POLL_MAX_COUNT,
    intervalSec: Number(readField(result, 3)) || QR_POLL_INTERVAL_SEC,
    nonce: String(readField(result, 4) ?? ''),
  }
}

/**
 * Step 3: Long-poll until the QR is scanned and approved on the phone.
 *
 * A timed-out hop (410/timeout — the transport already classifies it) means
 * "no user action yet"; keep polling up to maxCount. Any other error is fatal.
 */
export async function checkQrCodeVerifiedQr(
  ctx: any,
  sqr: string,
  maxCount: number,
  intervalSec: number,
): Promise<boolean> {
  for (let i = 0; i < maxCount; i++) {
    if (ctx.aborted) return false
    const fields: ThriftFieldTuple[] = [structField(1, [stringField(1, sqr)])]
    const data = encodeCallMessage('checkQrCodeVerified', ctx.seq++, fields)
    const result = await ctx.sendQrLongPoll(data, sqr, intervalSec * 1000)
    dbg('checkQrCodeVerified', result, (result as any).statusCode)
    // A poll hop ends in exactly one of three ways: the server held it open
    // and the QR was scanned (HTTP 200 with a result — verified), the hop
    // expired (410/timeout — keep polling), or a real error reply.
    if ((result as any).statusCode === 200 && !replyError(result)) return true
  }
  return false
}

/**
 * Step 4a: Try the stored QR certificate (skips the PIN when valid).
 *
 * An application-error reply (e.g. "no certificate registered" on a first
 * login) is the EXPECTED no-cert signal — it must read as `false` so the
 * flow takes the PIN path. Reading any field of an error struct as truthy
 * misclassified it as "certificate verified", skipped the PIN, and raced
 * the final token exchange ahead of the human's approval — the server then
 * rejected the whole login.
 *
 * @returns True when the certificate was accepted.
 */
export async function verifyCertificateQr(
  ctx: any,
  sqr: string,
  cert: string,
): Promise<boolean> {
  const certFields: ThriftFieldTuple[] = cert
    ? [stringField(1, sqr), stringField(2, cert)]
    : [stringField(1, sqr)]
  const data = encodeCallMessage(
    'verifyCertificate',
    ctx.seq++,
    [structField(1, certFields)],
  )
  const result = await ctx.sendQr(data)
  dbg('verifyCertificate', result, (result as any).statusCode)
  if (replyError(result)) {
    return false
  }
  return Boolean(readField(result, 1) || readField(result, 0))
}

/**
 * Step 4b: Issue the PIN shown on the primary device after a QR scan.
 */
export async function createPinCodeQr(ctx: any, sqr: string): Promise<string> {
  const fields: ThriftFieldTuple[] = [structField(1, [stringField(1, sqr)])]
  const data = encodeCallMessage('createPinCode', ctx.seq++, fields)
  const result = await ctx.sendQr(data)
  dbg('createPinCode', result, (result as any).statusCode)
  const err = replyError(result)
  if (err) {
    throw new Error(`createPinCode failed: [${err.code}] ${err.message}`)
  }
  const pin = readField(result, 1)
  if (!pin) {
    throw new Error(`createPinCode failed: ${JSON.stringify(result)}`)
  }
  return pin
}

/**
 * Step 4c: Long-poll until the PIN is entered on the phone.
 */
export async function checkPinCodeVerifiedQr(
  ctx: any,
  sqr: string,
  maxCount: number,
  intervalSec: number,
): Promise<boolean> {
  // Entering the PIN and approving the device are TWO phone-side actions,
  // and the long-poll releases on EACH session state change. The live trace
  // showed the first release ~7s after issue — the PIN submission, not the
  // approval — and completing the exchange on it raced the human's approval
  // and died with the server's error 4. The server's own contract
  // (longPollingMaxCount, observed 2) budgets the hops for exactly this:
  // consume them all, treating any release as progress, and only report
  // failure when no hop ever releases.
  let released = false
  for (let i = 0; i < maxCount; i++) {
    if (ctx.aborted) return false
    const fields: ThriftFieldTuple[] = [structField(1, [stringField(1, sqr)])]
    const data = encodeCallMessage('checkPinCodeVerified', ctx.seq++, fields)
    const result = await ctx.sendQrLongPoll(data, sqr, intervalSec * 1000)
    dbg('checkPinCodeVerified', result, (result as any).statusCode)
    if ((result as any).statusCode === 200 && !replyError(result)) {
      released = true
    }
  }
  return released
}

/**
 * Step 5: Complete the login — echo the nonce, exchange the session for the
 * auth token.
 *
 * Response per QrCodeLoginV2Response (oc4.q): 1 certificate, 3 tokenInfo
 * ([1] accessToken, [2] refreshToken, [3] issue time, [6] duration), 4 mid,
 * 6 metaData (map<string,string>, carries e2eeInfo when the QR URL carried
 * our E2EE public key).
 */
export async function qrCodeLoginV2ForSecureQr(
  ctx: any,
  sqr: string,
  nonce: string,
): Promise<any> {
  const fields: ThriftFieldTuple[] = [
    structField(1, [
      stringField(1, sqr),
      stringField(2, ctx.config.systemName),
      stringField(3, ctx.config.modelName),
      boolField(4, true),
      stringField(5, nonce),
    ]),
  ]
  const data = encodeCallMessage('qrCodeLoginV2ForSecure', ctx.seq++, fields)
  const result = await ctx.sendQr(data)
  console.error(
    '[QR-DEBUG] qrCodeLoginV2ForSecure raw:',
    JSON.stringify(result, (_k, v) => (typeof v === 'bigint' ? String(v) : v)),
  )
  const err = replyError(result)
  if (err) {
    // Error 100 = the QR code's own validity lapsed between issue and this
    // final call (the human's scan→approve→PIN time exceeded it). The fix is
    // a fresh QR, not a retry of this call.
    throw new Error(
      `qrCodeLoginV2ForSecure failed: [${err.code}] ${err.message}`,
    )
  }
  const certificate = readField(result, 1)
  const tokenInfo = readField(result, 3)
  const accessToken = tokenInfo?.[1]
  if (!accessToken) {
    throw new Error(`qrCodeLoginV2ForSecure failed: ${JSON.stringify(result)}`)
  }
  const metaData = readField(result, 6)
  let e2eeInfo: any = null
  // The ForSecure reply carries the keychain at field 10 (the reference
  // reads response[10] first); the legacy position was metaData.e2eeInfo.
  const rawE2eeInfo = readField(result, 10) ?? metaData?.e2eeInfo ?? metaData?.E2EEInfo
  if (rawE2eeInfo) {
    try {
      e2eeInfo =
        typeof rawE2eeInfo === 'string' ? JSON.parse(rawE2eeInfo) : rawE2eeInfo
    } catch {
      e2eeInfo = null
    }
  }
  return {
    accessToken,
    refreshToken: tokenInfo?.[2] ?? null,
    tokenIssueTimeEpochSec: Number(tokenInfo?.[3]) || null,
    durationUntilRefreshInSec: Number(tokenInfo?.[6]) || null,
    certificate: certificate ?? null,
    mid: readField(result, 4) ?? null,
    e2eeInfo,
  }
}
