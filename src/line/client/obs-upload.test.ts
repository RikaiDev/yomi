/**
 * The upload gateway refuses a body of a few megabytes over HTTP/1.1, so the
 * transport must really speak HTTP/2, and an oversized file must be refused
 * before it is read or sent.
 */

import { expect, spyOn, test } from 'bun:test'
import fs from 'node:fs/promises'
import http2 from 'node:http2'
import type { AddressInfo } from 'node:net'
import { handleSendFile, handleSendVideo } from '../../mcp/handlers/send.js'
import {
  LINE_UPLOAD_MAX_BYTES,
  postOverHttp2,
  uploadLineObsMediaObject,
  uploadTimeoutMs,
} from './obs-media-client.js'

/**
 * Run one check against a local HTTP/2-only server.
 *
 * @param onRequest - Server-side stream handler.
 * @param run - Check to run, given the server's base URL.
 */
async function withHttp2Server(
  onRequest: (
    stream: http2.ServerHttp2Stream,
    headers: http2.IncomingHttpHeaders,
  ) => void,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http2.createServer()
  server.on('stream', onRequest)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = server.address() as AddressInfo
    await run(`http://127.0.0.1:${port}`)
  } finally {
    server.close()
  }
}

test('a body of several megabytes arrives whole over HTTP/2', async () => {
  const body = Buffer.alloc(8 * 1024 * 1024, 7)
  let received = 0
  let requestPath: string | undefined
  await withHttp2Server(
    (stream, headers) => {
      requestPath = headers[':path']
      stream.on('data', (chunk) => {
        received += chunk.length
      })
      stream.on('end', () => {
        stream.respond({ ':status': 201, 'x-obs-oid': 'oid-large' })
        stream.end()
      })
    },
    async (baseUrl) => {
      const response = await postOverHttp2(
        `${baseUrl}/oa/r/talk/emv/reqid-test`,
        { 'Content-Type': 'application/octet-stream' },
        body,
      )
      expect(response.status).toBe(201)
      expect(response.headers['x-obs-oid']).toBe('oid-large')
    },
  )
  expect(received).toBe(body.length)
  expect(requestPath).toBe('/oa/r/talk/emv/reqid-test')
})

test('an upload the server never answers is abandoned', async () => {
  await withHttp2Server(
    () => {},
    async (baseUrl) => {
      await expect(
        postOverHttp2(`${baseUrl}/stalled`, {}, Buffer.alloc(1024), 100),
      ).rejects.toThrow('timed out')
    },
  )
})

test('a larger body is given more time', () => {
  // The largest body over a 1 Mbit/s line takes about 28 minutes.
  const minutes = uploadTimeoutMs(LINE_UPLOAD_MAX_BYTES) / 60_000
  expect(minutes).toBeGreaterThan(28)
  expect(uploadTimeoutMs(0)).toBe(60_000)
})

test('a refused upload reports its status', async () => {
  await expect(
    uploadLineObsMediaObject({
      accessToken: 'encrypted-token',
      data: Buffer.from('ciphertext'),
      mid: 'u123',
      objectPath: 'reqid-test',
      post: async () => ({ headers: {}, status: 413 }),
      sid: 'emv',
    }),
  ).rejects.toThrow('status=413')
})

test('an oversized file is refused before it is read or sent', async () => {
  const stat = spyOn(fs, 'stat').mockResolvedValue({
    size: LINE_UPLOAD_MAX_BYTES + 1024 * 1024,
  } as any)
  const readFile = spyOn(fs, 'readFile')
  let sends = 0
  const send = async () => {
    sends += 1
    return {}
  }
  const service: any = { sendFile: send, sendVideo: send }
  const args = { chatId: 'c123', filePath: '/tmp/large.mp4' }
  try {
    for (const result of [
      await handleSendFile(service, args),
      await handleSendVideo(service, args),
    ]) {
      expect((result as any).isError).toBe(true)
      expect(result.content[0].text).toContain(
        '201.0 MB, and the limit is 200.0 MB',
      )
    }
    expect(readFile).not.toHaveBeenCalled()
    expect(sends).toBe(0)
  } finally {
    stat.mockRestore()
    readFile.mockRestore()
  }
})
