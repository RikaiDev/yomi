import { afterEach, expect, test } from 'bun:test'
import {
  formatLoginTrace,
  LOGIN_TRACE_ENV,
  loginReplyErrorCode,
  printLoginTrace,
} from './login-trace.js'

const SECRET_REPLY = {
  fields: {
    0: {
      1: 'auth-token-secret',
      3: { 1: 'access-token-secret', 2: 'refresh-token-secret' },
      10: { encryptedKeyChain: 'keychain-secret', publicKey: 'pub-secret' },
    },
  },
}

afterEach(() => {
  delete process.env[LOGIN_TRACE_ENV]
})

test('a trace line carries label, status and outcome, never reply content', () => {
  const line = formatLoginTrace('qrCodeLoginV2ForSecure', SECRET_REPLY, 200)
  expect(line).toContain('qrCodeLoginV2ForSecure status=200 ok')
  expect(line).not.toContain('secret')
})

test('an application-error reply is traced by its code only', () => {
  const reply = { fields: { 1: { 1: 100, 2: 'message with a PIN 123456' } } }
  expect(loginReplyErrorCode(reply)).toBe(100)
  const line = formatLoginTrace('checkPinCodeVerified', reply)
  expect(line).toContain('status=- error=100')
  expect(line).not.toContain('123456')
})

test('nothing is printed unless the switch is on', () => {
  const lines: string[] = []
  const original = console.error
  console.error = (...args: unknown[]) => lines.push(args.join(' '))
  try {
    printLoginTrace('QR', 'one')
    process.env[LOGIN_TRACE_ENV] = '1'
    printLoginTrace('QR', 'two')
  } finally {
    console.error = original
  }
  expect(lines).toEqual(['[QR-TRACE] two'])
})
