/**
 * The one in-flight passwordless login, shared by every `login` protocol
 * path that cannot finish inside a single tool call.
 *
 * Two such paths exist and both need the same state: the 2026-07-28
 * multi-round-trip flow (./login-mrtr.ts), where the client re-calls `login`
 * after the human acts, and the two-call fallback (./login.ts), where the
 * model calls `login_complete`. Owned here rather than in either one so
 * neither imports the other.
 *
 * `runPwlessLogin` (../../cli/login.ts) remains the single login sequence —
 * this module only holds the promise and the PIN it produces.
 */
import type { PwlessLoginResult } from '../../cli/login.js'
import { runPwlessLogin } from '../../cli/login.js'
import { LINE_PIN_CODE_LIFETIME_MS } from '../../line/auth/pwless/index.js'
import type { LineProtocolService } from '../../line/core/service.js'
import { createCliLogger } from '../../util/log.js'

const log = createCliLogger('Yomi')

/**
 * How long a live pending login may be reused by a later `login` call for
 * the same phone/region, before treating it as stale and starting fresh.
 *
 * This is bound to LINE's real PIN code lifetime (~line/auth/pwless/index.ts,
 * an external fact from LINE Help Center, ~3 minutes) — NOT to how long
 * yomi's client is willing to keep polling (~16 minutes). A login started
 * 90 seconds ago is still very much alive and its PIN is still valid; the
 * only thing that actually kills a pending login early is LINE's own code
 * expiring, so that is the correct bound for "is this still worth reusing".
 */
const PIN_WINDOW_MS = LINE_PIN_CODE_LIFETIME_MS

/** How long a `login` call waits for LINE to issue a PIN before giving up. */
export const PIN_WAIT_TIMEOUT_MS = 20000

/** At most one in-flight passwordless login at a time. */
export interface PendingLogin {
  /** The runPwlessLogin promise itself — always awaitable, guarded separately against unhandled rejection. */
  promise: Promise<PwlessLoginResult>
  /** The PIN once LINE has issued it; null while still waiting. */
  pin: string | null
  /**
   * True once the flow reaches `waitingForBiometric` with `pin` still null —
   * the login had a valid stored certificate, so `requestPinCodeVerif` was
   * skipped entirely and no PIN will ever be issued for this attempt.
   */
  certSkippedPin: boolean
  phone: string
  region: string
  startedAt: number
  /** Resolves the instant `pin` is set OR `certSkippedPin` becomes true, so a later call can wait on either outcome. */
  pinReady: Promise<void>
}

let pendingLogin: PendingLogin | null = null

/** @returns The in-flight login, or null when none is pending. */
export function getPendingLogin(): PendingLogin | null {
  return pendingLogin
}

/**
 * The in-flight login only if it is still worth reusing: started within
 * LINE's PIN lifetime.
 *
 * @param now - Current epoch millis.
 * @returns The live pending login, or null.
 */
export function getLivePendingLogin(now: number): PendingLogin | null {
  if (!pendingLogin) {
    return null
  }
  return now - pendingLogin.startedAt < PIN_WINDOW_MS ? pendingLogin : null
}

/**
 * Start a new passwordless login in the background and register it as the
 * one in-flight pending login.
 *
 * The stored promise is the actual `runPwlessLogin` promise, so a later call
 * can await it and see the real success/failure. A `.catch()` is attached
 * immediately (its result discarded, not stored) so an abandoned login — one
 * nobody ever finishes — never surfaces as an unhandled rejection; this does
 * not affect what `promise` itself resolves/rejects with.
 *
 * @param service - LineProtocolService (not yet authenticated).
 * @param phone - Phone number in E.164 form.
 * @param region - Region code.
 * @returns The newly registered pending-login record.
 */
export function startPendingLogin(
  service: LineProtocolService,
  _identity: 'primary' | 'secondary',
  phone: string,
  region: string,
): PendingLogin {
  let resolvePinReady: () => void = () => {}
  const pinReady = new Promise<void>((resolve) => {
    resolvePinReady = resolve
  })

  const pending: Partial<PendingLogin> = {
    phone,
    region,
    pin: null,
    certSkippedPin: false,
    startedAt: Date.now(),
    pinReady,
  }

  const onPin = (pin: string) => {
    pending.pin = pin
    resolvePinReady()
  }
  const onBiometric = () => {
    log.warn('login.waiting_biometric', {
      action: 'approve the new device on your phone',
    })
    // Reaching biometric wait with no PIN ever set means a valid stored
    // certificate skipped the PIN step entirely (see LinePwlessLogin.login,
    // step 2-3) — resolve `pinReady` now so `waitForPin` doesn't block out
    // its full timeout waiting for a PIN that will never arrive.
    if (!pending.pin) {
      pending.certSkippedPin = true
      resolvePinReady()
    }
  }

  const promise = runPwlessLogin(service, 'primary', phone, region, {
    onPin,
    onWaitingBiometric: onBiometric,
  })
  promise.catch(() => {
    // Swallow here only to prevent an unhandled-rejection warning for a
    // login nobody completes; the real error still surfaces to whoever
    // awaits `promise` below.
  })

  pending.promise = promise
  pendingLogin = pending as PendingLogin
  return pendingLogin
}

/**
 * Wait for a pending login's PIN to arrive, bounded by a timeout.
 *
 * @param pending - The pending login to wait on.
 * @param timeoutMs - Maximum time to wait.
 * @returns The PIN, or `null` if it did not arrive within `timeoutMs` (also
 * the answer when a stored certificate skipped the PIN — check
 * `certSkippedPin` to tell the two apart).
 */
export async function waitForPin(
  pending: PendingLogin,
  timeoutMs: number,
): Promise<string | null> {
  if (pending.pin) {
    return pending.pin
  }
  return await Promise.race([
    pending.pinReady.then(() => pending.pin ?? null),
    new Promise<null>((resolve) => {
      setTimeout(() => resolve(null), timeoutMs)
    }),
  ])
}

/**
 * Await the in-flight login to completion and clear it either way. Never
 * touches credentials on the failure path — `runPwlessLogin` owns that.
 *
 * @param pending - The pending login to finish.
 * @returns The logged-in profile.
 * @throws Whatever `runPwlessLogin` failed with.
 */
export async function finishPendingLogin(
  pending: PendingLogin,
): Promise<PwlessLoginResult> {
  try {
    const result = await pending.promise
    log.info('login.complete', { mid: result.mid })
    return result
  } finally {
    pendingLogin = null
  }
}

/**
 * The one in-flight QR login, shared by the `login {qr:true}` +
 * `login_complete` pair. Mirrors the passwordless pending machinery above:
 * the flow runs in the background, the QR URL surfaces through the
 * `qrCreated` event as soon as the server issues it, and `login_complete`
 * awaits the same promise.
 *
 * The QR URL must reach the client UI as an IMAGE content block — never
 * relayed through the agent's own text output.
 */
export interface PendingQrLogin {
  /** The runQrLogin promise itself — resolves to the raw login result. */
  promise: Promise<any>
  /** The QR URL once the server has issued it; null while still waiting. */
  qrUrl: string | null
  /** The PIN once the cell's flow issues one; relayed to the agent. */
  pin?: string
  /** Resolves the instant `qrUrl` is set. */
  qrReady: Promise<void>
  startedAt: number
  /** Await completion and read the profile off the owning service. */
  finish(): Promise<PwlessLoginResult>
}

let pendingQrLogin: PendingQrLogin | null = null

/** @returns The in-flight QR login, or null when none is pending. */
export function getPendingQrLogin(): PendingQrLogin | null {
  return pendingQrLogin
}

/**
 * The in-flight QR login only if it is still worth reusing: started within
 * the flow's own polling window (server-side params default to 12 hops x
 * 30s = ~6 minutes; the deadline is the server's, not ours).
 */
export function getLivePendingQrLogin(now: number): PendingQrLogin | null {
  if (!pendingQrLogin) {
    return null
  }
  return now - pendingQrLogin.startedAt < QR_LIVE_WINDOW_MS
    ? pendingQrLogin
    : null
}

/** How long a live pending QR login stays reusable (~6 minutes). */
export const QR_LIVE_WINDOW_MS = 6 * 60 * 1000

/**
 * Start a new QR login in the background and register it as the one
 * in-flight pending QR login. The service emits `qrCreated` with the URL the
 * moment the server issues the QR.
 */
export function startPendingQrLogin(
  service: LineProtocolService,
  identity: 'primary' | 'secondary',
): PendingQrLogin {
  let resolveQrReady: () => void = () => {}
  const qrReady = new Promise<void>((resolve) => {
    resolveQrReady = resolve
  })

  const pending: Partial<PendingQrLogin> = {
    qrUrl: null,
    startedAt: Date.now(),
    qrReady,
  }

  const onQrCreated = (url: string) => {
    // Write through to the REGISTERED pending object — `pending` is a
    // separate partial whose qrUrl waitForQr never reads. This lost-write
    // is why the MCP QR path never surfaced a QR (v0.7.13 .. today).
    if (pendingQrLogin) pendingQrLogin.qrUrl = url
    resolveQrReady()
  }
  service.once('qrCreated', onQrCreated)
  // The PIN (when this cell's flow issues one) is relayed to the agent —
  // the phone is the input device, the chat is the display.
  const onQrPin = (pin: string) => {
    if (pendingQrLogin) pendingQrLogin.pin = pin
  }
  service.on('pinCreated', onQrPin)

  const promise = service.startQrLogin(identity).finally(() => {
    service.off('qrCreated', onQrCreated)
    service.off('pinCreated', onQrPin)
  })
  // An abandoned login — one nobody ever finishes — must never surface as an
  // unhandled rejection; the real failure still reaches whoever awaits it.
  promise.catch(() => {})

  pendingQrLogin = {
    promise,
    qrUrl: null,
    qrReady,
    startedAt: pending.startedAt!,
    async finish() {
      try {
        await promise
        const profile = service.profile
        log.info('login.complete', { method: 'qr', mid: profile?.mid ?? null })
        return {
          mid: profile?.mid ?? null,
          displayName: profile?.displayName ?? null,
        }
      } finally {
        pendingQrLogin = null
      }
    },
  }
  return pendingQrLogin
}

/**
 * Wait for the QR URL to be issued.
 *
 * @param pending - The pending QR login to wait on.
 * @param timeoutMs - Maximum time to wait.
 * @returns The QR URL, or `null` if it did not arrive within `timeoutMs`.
 */
export async function waitForQr(
  pending: PendingQrLogin,
  timeoutMs: number,
): Promise<string | null> {
  if (pending.qrUrl) {
    return pending.qrUrl
  }
  return await Promise.race([
    pending.qrReady.then(() => pending.qrUrl ?? null),
    new Promise<null>((resolve) => {
      setTimeout(() => resolve(null), timeoutMs)
    }),
  ])
}

/**
 * Await the in-flight QR login to completion and clear it either way. Never
 * touches credentials on the failure path — the QR flow owns that.
 *
 * @param pending - The pending QR login to finish.
 * @returns The logged-in profile identity.
 * @throws Whatever the QR login failed with.
 */
export async function finishPendingQrLogin(
  pending: PendingQrLogin,
): Promise<PwlessLoginResult> {
  return pending.finish()
}

/** How long a live pending email login stays reusable. */
export const EMAIL_LIVE_WINDOW_MS = 10 * 60 * 1000

export interface PendingEmailLogin {
  promise: Promise<any>
  pin: string | null
  pinReady: Promise<void>
  startedAt: number
  finish(): Promise<PwlessLoginResult>
}

let pendingEmailLogin: PendingEmailLogin | null = null

/** @returns The in-flight email login, or null when none is pending. */
export function getPendingEmailLogin(): PendingEmailLogin | null {
  return pendingEmailLogin
}

export function getLivePendingEmailLogin(
  now: number,
): PendingEmailLogin | null {
  if (!pendingEmailLogin) return null
  return now - pendingEmailLogin.startedAt < EMAIL_LIVE_WINDOW_MS
    ? pendingEmailLogin
    : null
}

/**
 * Start the email login for one matrix cell in the background and register
 * it as the one in-flight pending email login. The PIN the cell's flow
 * issues is captured the moment it is emitted — the agent relays it.
 */
export function startPendingEmailLogin(
  service: LineProtocolService,
  identity: 'primary' | 'secondary',
  email: string,
  password: string,
): PendingEmailLogin {
  let resolvePinReady: () => void = () => {}
  const pinReady = new Promise<void>((resolve) => {
    resolvePinReady = resolve
  })

  const pending: Partial<PendingEmailLogin> = {
    pin: null,
    startedAt: Date.now(),
    pinReady,
  }

  const onPin = (pin: string) => {
    if (pendingEmailLogin) pendingEmailLogin.pin = pin
    resolvePinReady()
  }

  const promise = service
    .startEmailLogin(identity, email, password)
    .finally(() => {})
  promise.catch(() => {})
  service.on('pinCreated', onPin)

  pendingEmailLogin = {
    promise,
    pin: null,
    pinReady,
    startedAt: pending.startedAt!,
    async finish() {
      try {
        await promise
        const profile = service.profile
        log.info('login.complete', {
          method: 'email',
          mid: profile?.mid ?? null,
        })
        return {
          mid: profile?.mid ?? null,
          displayName: profile?.displayName ?? null,
        }
      } finally {
        service.off('pinCreated', onPin)
        pendingEmailLogin = null
      }
    },
  }
  return pendingEmailLogin
}

/** Await the in-flight email login to completion and clear it either way. */
export async function finishPendingEmailLogin(
  pending: PendingEmailLogin,
): Promise<PwlessLoginResult> {
  return pending.finish()
}
