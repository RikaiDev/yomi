import { expect, spyOn, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import https from 'node:https'
import { LINE_APP_CONFIG } from '../core/config.js'
import {
  downloadLineMessageData,
  downloadLineObsMediaObject,
  uploadLineObsMediaObject,
} from './obs-media-client.js'

const SECONDARY_IDENTITY = {
  lineApp: 'ANDROIDSECONDARY\t16.7.0\tANDROID\t14',
  userAgent: 'Line/16.7.0',
}

test('OBS download sends the session client identity, not the desktop defaults', async () => {
  expect(SECONDARY_IDENTITY.lineApp).not.toBe(LINE_APP_CONFIG.lineApp)
  expect(SECONDARY_IDENTITY.userAgent).not.toBe(LINE_APP_CONFIG.userAgent)
  const calls: Array<Record<string, any>> = []
  const spy = spyOn(https, 'request').mockImplementation(((
    options: any,
    callback: any,
  ) => {
    calls.push(options)
    const req = new EventEmitter() as any
    req.destroy = () => {}
    req.end = () => {
      const res = new EventEmitter() as any
      res.statusCode = 200
      callback(res)
      res.emit('data', Buffer.from('encrypted-bytes'))
      res.emit('end')
    }
    return req
  }) as any)

  try {
    const result = await downloadLineObsMediaObject(
      {
        authToken: 'session-token',
        ...SECONDARY_IDENTITY,
      },
      {
        messageId: '628227866605650533',
        oid: 'oid-1',
        sid: 'emf',
      },
    )
    expect(result.toString()).toBe('encrypted-bytes')
    expect(calls).toHaveLength(1)
    const headers = calls[0]?.headers as Record<string, string>
    expect(headers['User-Agent']).toBe(SECONDARY_IDENTITY.userAgent)
    expect(headers['X-Line-Application']).toBe(SECONDARY_IDENTITY.lineApp)
    expect(headers['X-Line-Access']).toBe('session-token')
  } finally {
    spy.mockRestore()
  }
})

test('OBS legacy download sends the session client identity', async () => {
  const originalFetch = globalThis.fetch
  let capturedHeaders: Headers | undefined
  globalThis.fetch = (async (_input, init) => {
    capturedHeaders = new Headers(init?.headers)
    return new Response(Uint8Array.from([0x25, 0x50, 0x44, 0x46]), {
      status: 200,
      headers: { 'content-type': 'application/pdf' },
    })
  }) as typeof fetch

  try {
    await downloadLineMessageData(
      { authToken: 'session-token', ...SECONDARY_IDENTITY },
      { messageId: '628227866605650533' },
    )
    expect(capturedHeaders?.get('user-agent')).toBe(
      SECONDARY_IDENTITY.userAgent,
    )
    expect(capturedHeaders?.get('x-line-application')).toBe(
      SECONDARY_IDENTITY.lineApp,
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('OBS upload sends the session client identity', async () => {
  const originalFetch = globalThis.fetch
  let capturedHeaders: Headers | undefined
  globalThis.fetch = (async (_input, init) => {
    capturedHeaders = new Headers(init?.headers)
    return new Response(null, {
      status: 201,
      headers: { 'x-obs-oid': 'oid-uploaded' },
    })
  }) as typeof fetch

  try {
    const result = await uploadLineObsMediaObject({
      accessToken: 'encrypted-token',
      data: Buffer.from('ciphertext'),
      mid: 'u123',
      objectPath: 'reqid-test',
      sid: 'emi',
      ...SECONDARY_IDENTITY,
    })
    expect(result.oid).toBe('oid-uploaded')
    expect(capturedHeaders?.get('user-agent')).toBe(
      SECONDARY_IDENTITY.userAgent,
    )
    expect(capturedHeaders?.get('x-line-application')).toBe(
      SECONDARY_IDENTITY.lineApp,
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('legacy Talk media uses OBS message route, not a TalkService method', async () => {
  const originalFetch = globalThis.fetch
  const calls: Array<{ url: string; init?: RequestInit }> = []
  globalThis.fetch = (async (input, init) => {
    calls.push({ url: String(input), init })
    return new Response(Uint8Array.from([0xff, 0xd8, 0xff]), {
      status: 200,
      headers: { 'content-type': 'image/jpeg; charset=binary' },
    })
  }) as typeof fetch

  try {
    const result = await downloadLineMessageData(
      {
        authToken: 'session-token',
      },
      { messageId: '628227866605650533', preview: true },
    )
    expect(result.bytes).toEqual(Buffer.from([0xff, 0xd8, 0xff]))
    expect(result.mimeType).toBe('image/jpeg')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe(
      'https://obs.line-apps.com/r/talk/m/628227866605650533/preview',
    )
    expect(calls[0]?.init?.method).toBe('GET')
    const headers = new Headers(calls[0]?.init?.headers)
    expect(headers.get('x-line-access')).toBe('session-token')
    expect(headers.get('x-line-application')).toBeTruthy()
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('legacy Talk media routes original content without preview suffix', async () => {
  const originalFetch = globalThis.fetch
  const calls: string[] = []
  globalThis.fetch = (async (input) => {
    calls.push(String(input))
    return new Response(Uint8Array.from([0x25, 0x50, 0x44, 0x46]), {
      status: 200,
      headers: { 'content-type': 'application/pdf' },
    })
  }) as typeof fetch

  try {
    const result = await downloadLineMessageData(
      { authToken: 'session-token' },
      { messageId: '628227866605650533' },
    )
    expect(result.bytes.length).toBe(4)
    expect(result.mimeType).toBe('application/pdf')
    expect(calls).toEqual([
      'https://obs.line-apps.com/r/talk/m/628227866605650533',
    ])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('Square media uses the g2 OBS namespace', async () => {
  const originalFetch = globalThis.fetch
  const calls: string[] = []
  globalThis.fetch = (async (input) => {
    calls.push(String(input))
    return new Response(Uint8Array.from([0xff, 0xd8, 0xff]), {
      status: 200,
      headers: { 'content-type': 'image/jpeg' },
    })
  }) as typeof fetch

  try {
    await downloadLineMessageData(
      { authToken: 'session-token' },
      { messageId: 'square-message-1', preview: true, square: true },
    )
    expect(calls).toEqual([
      'https://obs.line-apps.com/r/g2/m/square-message-1/preview',
    ])
  } finally {
    globalThis.fetch = originalFetch
  }
})
