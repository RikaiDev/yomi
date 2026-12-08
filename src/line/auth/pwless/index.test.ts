/**
 * Unit tests for the passwordless login orchestrator's failure reporting.
 *
 * GitHub issue #8: the phone-side PIN prompt stopped being delivered for
 * third-party passwordless logins (PIN issued, long-poll expires, no
 * approval ever arrives). The failure message must describe what actually
 * happened — not blame a PIN the user never had a chance to enter.
 */

import { describe, expect, test } from 'bun:test'
import { LinePwlessLogin } from './index.js'

describe('LinePwlessLogin pin-verification failure', () => {
  test('an exhausted long-poll names the undelivered prompt, not user error', async () => {
    const login = new LinePwlessLogin({ quiet: true })
    // Stub every network step: session created, PIN issued, then the
    // long-poll exhausts without an approval — the exact #8 signature.
    const stub = login as unknown as {
      sendPwless: (data: Buffer) => Promise<{ fields: Record<number, unknown> }>
      sendPwlessLongPoll: (data: Buffer) => Promise<{ fields?: undefined }>
    }
    let call = 0
    stub.sendPwless = async () => {
      call += 1
      // Shapes mirror steps.ts: createSession reads fields[0][1],
      // verifyLoginCertificate reads fields[0]/fields[1] presence, and
      // requestPinCodeVerif reads fields[0][1] as the PIN.
      if (call === 1) return { fields: { 0: { 1: 'session-1' } } } // createSession
      if (call === 2) return { fields: { 1: {} } } // cert invalid → PIN path
      return { fields: { 0: { 1: '123456' } } } // requestPinCodeVerif
    }
    stub.sendPwlessLongPoll = async () => ({}) // long-poll expires, no approval

    let failure: Error | null = null
    await login.login('+886900000000', 'TW').catch((error: Error) => {
      failure = error
    })

    expect(failure).toBeInstanceOf(Error)
    const message = (failure as Error).message
    expect(message).toContain('LINE never reported it as entered')
    // Error strings face end users: no issue numbers, no tracker links —
    // a person staring at the terminal has no idea what "#8" is.
    expect(message).not.toMatch(/#\d+|issues\/\d+/)
    // It must NOT read like user error anymore.
    expect(message).not.toContain('PIN verification failed or timed out')
    // It must offer the working alternative.
    expect(message).toContain('yomi login --qr')
  })
})
