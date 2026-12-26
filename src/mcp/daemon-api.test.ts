/**
 * Daemon desktop API tests (/api/v1/*): commands, multipart uploads, raw
 * media, SSE events, session snapshot, login streaming and remote auth.
 */

import { describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LineProtocolService } from '../line/core/service.js'
import {
  authorizeDaemonRequest,
  daemonInfoPath,
  daemonLockPath,
  daemonSocketPath,
  isLoopbackAddress,
  startDaemonServer,
} from './daemon.js'

// Hermetic data dir: these tests start real daemons/locks and must never
// touch the machine's own daemon.
process.env.YOMI_DATA_DIR = mkdtempSync(join(tmpdir(), 'yomi-api-test-data-'))
process.env.YOMI_NO_KEYCHAIN = '1'
process.env.YOMI_NO_UPDATE_CHECK = '1'
process.env.YOMI_NO_CAPTURE = '1'

interface StubCalls {
  sent: Array<{ chatId: string; text: string; metadata: any }>
  images: Array<{ chatId: string; bytes: Buffer; fileName: string | null }>
}

function makeStubService(connected: boolean): {
  service: LineProtocolService
  client: EventEmitter
  calls: StubCalls
} {
  const client = new EventEmitter() as any
  client.updateContactNotificationDisabled = async () => {}
  const service = new EventEmitter() as any
  const calls: StubCalls = { sent: [], images: [] }
  service.client = connected ? client : null
  service.profile = connected
    ? {
        mid: 'u_self',
        displayName: 'Me',
        picturePath: '/pic.jpg',
        statusMessage: 'hi',
      }
    : null
  service.loginRequired = !connected
  service.loginReason = connected ? null : 'unavailable'
  service.captureOwner = false
  service.credentialStore = { set: async () => {}, get: async () => null }
  service.resumeSession = async () => connected
  service.startPwlessLogin = async () => {
    service.emit('pinCreated', '9876')
    service.emit('waitingForBiometric')
    service.profile = { mid: 'u_new', displayName: 'New' }
    service.loginRequired = false
    service.loginReason = null
    service.client = client
    service.emit('state', 'connected')
  }
  service.sendMessage = async (
    chatId: string,
    text: string,
    metadata?: any,
  ) => {
    calls.sent.push({ chatId, text, metadata })
    return { messageId: 'sent-1' }
  }
  service.sendImage = async (
    chatId: string,
    bytes: Buffer,
    fileName: string | null,
  ) => {
    calls.images.push({ chatId, bytes: Buffer.from(bytes), fileName })
    return { messageId: 'img-1', oid: 'oid-1' }
  }
  return {
    service: service as LineProtocolService,
    client,
    calls,
  }
}

async function withDaemon(
  options: Parameters<typeof startDaemonServer>[0],
  run: (context: { port: number }) => Promise<void>,
): Promise<void> {
  const { server, port } = await startDaemonServer({
    port: 0,
    quiet: true,
    watchdog: false,
    ...options,
  })
  try {
    await run({ port })
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    try {
      rmSync(daemonInfoPath())
    } catch {}
    try {
      rmSync(daemonSocketPath())
    } catch {}
    try {
      rmSync(daemonLockPath())
    } catch {}
  }
}

function httpCall(
  port: number,
  path: string,
  options: {
    method?: string
    headers?: Record<string, string>
    body?: string | URLSearchParams | FormData
  } = {},
): Promise<{ status: number; body: string; headers: Record<string, any> }> {
  return new Promise((resolve, reject) => {
    const method = options.method ?? 'POST'
    const headers: Record<string, string> = {
      Host: `localhost:${port}`,
      ...(options.headers ?? {}),
    }
    let payload: string | Buffer | undefined
    if (options.body instanceof FormData) {
      // Let fetch generate the multipart boundary, then rebuild the request.
      fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: { ...(options.headers ?? {}) },
        body: options.body,
      }).then(async (res) => {
        const text = await res.text()
        resolve({
          status: res.status,
          body: text,
          headers: Object.fromEntries(res.headers.entries()),
        })
      }, reject)
      return
    }
    if (typeof options.body === 'string') payload = options.body
    else if (options.body) payload = options.body.toString()
    if (payload !== undefined) {
      headers['Content-Type'] ??= 'application/json'
      headers['Content-Length'] = String(Buffer.byteLength(payload))
    }
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method,
        headers,
        setHost: false,
      },
      (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => {
          body += chunk
        })
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body,
            headers: res.headers as Record<string, any>,
          })
        })
      },
    )
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

describe('daemon authorization', () => {
  test('loopback is trusted and remote callers must present the bearer token', () => {
    expect(isLoopbackAddress('127.0.0.1')).toBe(true)
    expect(isLoopbackAddress('::1')).toBe(true)
    expect(isLoopbackAddress('::ffff:127.0.0.1')).toBe(true)
    expect(isLoopbackAddress('192.168.1.20')).toBe(false)

    expect(
      authorizeDaemonRequest({
        remoteAddress: '127.0.0.1',
        authorization: undefined,
        token: 'secret',
      }),
    ).toBe('ok')
    expect(
      authorizeDaemonRequest({
        remoteAddress: '192.168.1.20',
        authorization: undefined,
        token: undefined,
      }),
    ).toBe('forbidden')
    expect(
      authorizeDaemonRequest({
        remoteAddress: '192.168.1.20',
        authorization: 'Bearer wrong',
        token: 'secret',
      }),
    ).toBe('unauthorized')
    expect(
      authorizeDaemonRequest({
        remoteAddress: '192.168.1.20',
        authorization: 'Bearer secret',
        token: 'secret',
      }),
    ).toBe('ok')
  })
})

describe('daemon /api/v1 command API', () => {
  test('runs bridge commands over JSON and rejects unknown commands', async () => {
    const { service } = makeStubService(false)
    await withDaemon({ service }, async ({ port }) => {
      const res = await httpCall(port, '/api/v1/commands/desktop-inbox', {
        body: JSON.stringify({ args: [] }),
      })
      expect(res.status).toBe(200)
      const json = JSON.parse(res.body)
      expect(json.exitCode).toBe(0)
      expect(JSON.parse(json.stdout)).toEqual({
        session: { connected: false, reason: 'unavailable' },
        chats: [],
      })

      const unknown = await httpCall(port, '/api/v1/commands/run-shell', {
        body: JSON.stringify({ args: [] }),
      })
      expect(unknown.status).toBe(400)

      const foreign = await httpCall(port, '/api/v1/commands/desktop-inbox', {
        headers: { Host: `evil.example:${port}` },
        body: JSON.stringify({ args: [] }),
      })
      expect(foreign.status).toBe(403)
      expect(foreign.body).toContain('Invalid Host')

      const health = await httpCall(port, '/health', { method: 'GET' })
      expect(health.status).toBe(200)
      expect(JSON.parse(health.body).commands).toBe(true)
    })
  })

  test('maps the YOMI_MENTIONS_JSON environment side channel into mentions', async () => {
    const { service, calls } = makeStubService(true)
    await withDaemon({ service }, async ({ port }) => {
      const res = await httpCall(port, '/api/v1/commands/send-message', {
        body: JSON.stringify({
          args: ['u_chat', 'hi @Alice there'],
          environment: {
            YOMI_MENTIONS_JSON: JSON.stringify([
              { mid: 'u_alice', name: 'Alice' },
            ]),
          },
        }),
      })
      expect(res.status).toBe(200)
      const json = JSON.parse(res.body)
      expect(json.exitCode).toBe(0)
      expect(calls.sent).toHaveLength(1)
      expect(calls.sent[0].chatId).toBe('u_chat')
      expect(calls.sent[0].text).toBe('hi @Alice there')
      expect(String(calls.sent[0].metadata?.MENTION)).toContain('u_alice')
    })
  })

  test('accepts multipart uploads and substitutes each @file argument', async () => {
    const { service, calls } = makeStubService(true)
    await withDaemon({ service }, async ({ port }) => {
      const form = new FormData()
      form.append('args', JSON.stringify(['u_chat', '@file']))
      form.append(
        'files',
        new File([new Uint8Array([1, 2, 3, 4])], 'photo.png', {
          type: 'image/png',
        }),
      )
      const res = await httpCall(port, '/api/v1/commands/send-image', {
        body: form,
      })
      expect(res.status).toBe(200)
      expect(JSON.parse(res.body).exitCode).toBe(0)
      expect(calls.images).toHaveLength(1)
      expect([...calls.images[0].bytes]).toEqual([1, 2, 3, 4])
      expect(calls.images[0].fileName).toBe('photo.png')

      const missing = await httpCall(port, '/api/v1/commands/send-image', {
        body: JSON.stringify({ args: ['u_chat', '@file'] }),
      })
      expect(missing.status).toBe(400)
    })
  })
})

describe('daemon /api/v1 media, session and login', () => {
  test('streams media as raw bytes with MIME type and encoded filename', async () => {
    const { service } = makeStubService(true)
    const captured: any[] = []
    await withDaemon(
      {
        service,
        mediaFetcher: (async (
          _service: any,
          chatId: string,
          messageId: string,
          preview: boolean,
        ) => {
          captured.push({ chatId, messageId, preview })
          return {
            bytes: Buffer.from([9, 8, 7]),
            mimeType: 'image/png',
            fileName: 'a b.png',
            contentType: 1,
          }
        }) as any,
      },
      async ({ port }) => {
        const res = await fetch(
          `http://127.0.0.1:${port}/api/v1/media?chatId=u_chat&messageId=m_1&original=1`,
        )
        expect(res.status).toBe(200)
        expect(res.headers.get('content-type')).toBe('image/png')
        expect(
          decodeURIComponent(res.headers.get('x-yomi-file-name') ?? ''),
        ).toBe('a b.png')
        expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([9, 8, 7])
        expect(captured).toEqual([
          { chatId: 'u_chat', messageId: 'm_1', preview: false },
        ])

        const missing = await httpCall(port, '/api/v1/media?chatId=u_chat', {
          method: 'GET',
        })
        expect(missing.status).toBe(400)
      },
    )
  })

  test('reports session status and unavailable media without a session', async () => {
    const connected = makeStubService(true)
    await withDaemon({ service: connected.service }, async ({ port }) => {
      const res = await httpCall(port, '/api/v1/session', { method: 'GET' })
      expect(res.status).toBe(200)
      expect(JSON.parse(res.body)).toEqual({
        connected: true,
        mid: 'u_self',
        displayName: 'Me',
        pictureUrl: 'https://obs.line-scdn.net/pic.jpg',
        statusMessage: 'hi',
        reason: null,
      })
    })
    const disconnected = makeStubService(false)
    await withDaemon({ service: disconnected.service }, async ({ port }) => {
      const session = await httpCall(port, '/api/v1/session', {
        method: 'GET',
      })
      expect(JSON.parse(session.body).connected).toBe(false)
      const media = await httpCall(
        port,
        '/api/v1/media?chatId=u_chat&messageId=m_1',
        { method: 'GET' },
      )
      expect(media.status).toBe(503)
    })
  })

  test('streams CLI-compatible login lines', async () => {
    const { service } = makeStubService(false)
    await withDaemon({ service }, async ({ port }) => {
      const res = await httpCall(port, '/api/v1/login', {
        body: JSON.stringify({ phone: '+886912345678', region: 'TW' }),
      })
      expect(res.status).toBe(200)
      expect(res.body).toContain('[Yomi] PIN: 9876')
      expect(res.body).toContain('[Yomi] Waiting for you to approve')
      expect(res.body).toContain(
        '[Yomi] Login successful. mid=u_new displayName=New',
      )

      const invalid = await httpCall(port, '/api/v1/login', {
        body: JSON.stringify({ phone: 'nope' }),
      })
      expect(invalid.status).toBe(400)

      const unsupported = await httpCall(port, '/api/v1/login', {
        body: JSON.stringify({ phone: '+886912345678', method: 'qr' }),
      })
      expect(unsupported.status).toBe(400)
    })
  })
})

describe('daemon /api/v1/events', () => {
  test('streams the session snapshot and live operation, message and session events', async () => {
    const { service, client } = makeStubService(true)
    const messageFetcher = async () => [
      { id: 'm_new', fromMid: 'u_peer', text: 'hello' },
    ]
    await withDaemon(
      { service, messageFetcher: messageFetcher as any },
      async ({ port }) => {
        const chunks: string[] = []
        const req = httpRequest(
          {
            host: '127.0.0.1',
            port,
            path: '/api/v1/events',
            method: 'GET',
            headers: {
              Host: `localhost:${port}`,
              Accept: 'text/event-stream',
            },
            setHost: false,
          },
          (res) => {
            res.setEncoding('utf8')
            res.on('data', (chunk: string) => chunks.push(chunk))
          },
        )
        req.on('error', () => {})
        req.end()
        const waitFor = async (needle: string) => {
          const deadline = Date.now() + 3000
          while (Date.now() < deadline) {
            if (chunks.join('').includes(needle)) return true
            await new Promise((resolve) => setTimeout(resolve, 20))
          }
          return false
        }
        try {
          expect(await waitFor('event: session')).toBe(true)
          expect(chunks.join('')).toContain(
            'data: {"connected":true,"reason":null}',
          )

          client.emit('operation', {
            type: 55,
            param1: 'u_chat',
            param2: 'm_read',
            revision: 7,
            createdTime: 123,
          })
          expect(await waitFor('event: operation')).toBe(true)
          expect(chunks.join('')).toContain(
            'data: {"type":55,"chatId":"u_chat","messageId":"m_read","revision":7,"createdTime":123}',
          )

          client.emit('message', {
            id: 'm_new',
            from: 'u_peer',
            to: 'u_self',
            toType: 0,
            createdTime: 200,
          })
          expect(await waitFor('event: message')).toBe(true)
          expect(chunks.join('')).toContain(
            'data: {"chatId":"u_peer","message":{"id":"m_new","fromMid":"u_peer","text":"hello"}}',
          )

          ;(service as any).loginRequired = true
          ;(service as any).loginReason = 'expired'
          ;(service as any).emit('line:loginRequired', { reason: 'expired' })
          expect(await waitFor('"reason":"expired"')).toBe(true)
        } finally {
          req.destroy()
        }
      },
    )
  })
})
