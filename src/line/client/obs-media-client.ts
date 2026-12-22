import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import http2 from 'node:http2'
import https from 'node:https'
import { LINE_APP_CONFIG } from '../core/config.js'
import { TBinaryWriter } from '../core/thrift/binary/binary-writer.js'
import { THRIFT_TYPE } from '../core/thrift/types.js'

const OBS_HOST = 'obs.line-apps.com'
// Uploads do NOT go to the OBS domain — they POST through the LINE gateway
// (LINE_GW_HOST_DOMAIN). obs.line-apps.com returns 400 for the /oa/ upload
// route; only the gateway accepts it, and only with an encrypted access token.
const OBS_UPLOAD_HOST = 'gwz.line.naver.jp'

/**
 * Largest upload body Yomi sends. This is the largest body the gateway has been
 * measured to accept over HTTP/2, not a limit LINE publishes. Anything above it
 * is refused locally, before the file is read or any request is made.
 */
export const LINE_UPLOAD_MAX_BYTES = 200 * 1024 * 1024

/** Time allowed for connecting and for the gateway to answer. */
const UPLOAD_BASE_TIMEOUT_MS = 60_000

/** Slowest upload speed that is still given time to finish (1 Mbit/s). */
const UPLOAD_MIN_BYTES_PER_SECOND = 125_000

/**
 * Time allowed for one upload. It grows with the body because delivery progress
 * cannot be observed: a runtime may report data as written, or a stream as
 * idle, while the bytes are still in its own buffer.
 *
 * @param byteLength - Size of the body, in bytes.
 * @returns Time limit in milliseconds.
 */
export function uploadTimeoutMs(byteLength: number): number {
  return (
    UPLOAD_BASE_TIMEOUT_MS +
    Math.ceil((byteLength / UPLOAD_MIN_BYTES_PER_SECOND) * 1000)
  )
}

/**
 * Refuse a body that is over {@link LINE_UPLOAD_MAX_BYTES}.
 *
 * @param byteLength - Size of the media, in bytes.
 */
export function assertUploadSize(byteLength: number): void {
  if (byteLength <= LINE_UPLOAD_MAX_BYTES) return
  const toMb = (bytes: number) => (bytes / (1024 * 1024)).toFixed(1)
  throw new Error(
    `Media is too large to send: ${toMb(byteLength)} MB, and the limit is ${toMb(LINE_UPLOAD_MAX_BYTES)} MB. Nothing was sent.`,
  )
}

/**
 * POST one body over HTTP/2.
 *
 * HTTP/2 is explicit because the gateway answers 413 to a body of a few
 * megabytes over HTTP/1.1, and a runtime's `fetch` may use HTTP/1.1 without
 * saying so.
 *
 * @param url - Full request URL.
 * @param headers - Request headers.
 * @param body - Request body.
 * @param timeoutMs - Time allowed for the whole upload.
 * @returns Response status and headers.
 */
export async function postOverHttp2(
  url: string,
  headers: Record<string, string>,
  body: Buffer,
  timeoutMs = uploadTimeoutMs(body.length),
): Promise<{ status: number; headers: http2.IncomingHttpHeaders }> {
  const { origin, pathname } = new URL(url)
  const session = http2.connect(origin)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error('LINE OBS upload timed out')),
        timeoutMs,
      )
      session.on('error', reject)
      const request = session.request({
        ...headers,
        ':method': 'POST',
        ':path': pathname,
        'content-length': String(body.length),
      })
      request.on('error', reject)
      request.on('close', () =>
        reject(new Error('LINE OBS upload closed without a response')),
      )
      request.on('response', (responseHeaders) =>
        resolve({
          headers: responseHeaders,
          status: Number(responseHeaders[':status']),
        }),
      )
      request.end(body)
    })
  } finally {
    clearTimeout(timer)
    session.destroy()
  }
}

/**
 * Resolve the client identity a request must present.
 *
 * A session token is bound to the client type it was issued to
 * (e.g. ANDROIDSECONDARY vs DESKTOPMAC), so requests must carry the
 * client's own lineApp/userAgent. Fall back to LINE_APP_CONFIG only when
 * the caller has no session identity (legacy callers and login flows).
 *
 * @param client - LINE protocol client carrying the session identity.
 * @returns Line application and user agent strings for request headers.
 */
function resolveClientIdentity(client: any): {
  lineApp: string
  userAgent: string
} {
  return {
    lineApp: client?.lineApp || LINE_APP_CONFIG.lineApp,
    userAgent: client?.userAgent || LINE_APP_CONFIG.userAgent,
  }
}

/**
 * Download media sent by a legacy/non-E2EE Talk client.
 *
 * These messages do not carry the OID/SID pair used by the newer E2EE OBS
 * object format.  LINE's self-client protocol exposes them under the message
 * object route instead:
 *   GET https://obs.line-apps.com/r/talk/m/{messageId}[\/preview]
 *
 * This is deliberately not implemented as a TalkService call.  There is no
 * `downloadMessageContent*` method on the current `/S4` service; sending such
 * a Thrift call yields `Invalid method name`.
 */
export async function downloadLineMessageData(
  client: any,
  options: { messageId: string; preview?: boolean; square?: boolean },
): Promise<{ bytes: Buffer; mimeType: string | null }> {
  const messageId = String(options.messageId || '').trim()
  if (!messageId) {
    throw new Error('LINE legacy media download requires a message id')
  }
  const suffix = options.preview ? '/preview' : ''
  const namespace = options.square ? 'g2' : 'talk'
  const requestUrl = `https://${OBS_HOST}/r/${namespace}/m/${encodeURIComponent(messageId)}${suffix}`
  const identity = resolveClientIdentity(client)
  const response = await fetch(requestUrl, {
    method: 'GET',
    headers: {
      Accept: 'application/json, text/plain, */*',
      'User-Agent': identity.userAgent,
      'X-Line-Access': client.authToken,
      'X-Line-Application': identity.lineApp,
    },
  })
  const bytes = Buffer.from(await response.arrayBuffer())
  if (!response.ok || bytes.length === 0) {
    throw new Error(
      `LINE legacy media download failed: status=${response.status} bytes=${bytes.length}`,
    )
  }
  return {
    bytes,
    mimeType: response.headers.get('content-type')?.split(';', 1)[0] || null,
  }
}

/**
 * Build LINE talk metadata required for OBS media downloads.
 *
 * @param messageId - LINE message id.
 * @returns Base64 encoded X-Talk-Meta header.
 */
function buildTalkMeta(messageId: string): string {
  const writer = new TBinaryWriter()
  writer.writeFieldBegin(4, THRIFT_TYPE.STRING)
  writer.writeString(messageId)
  writer.writeFieldBegin(27, THRIFT_TYPE.LIST)
  writer.writeList(THRIFT_TYPE.STRUCT, [])
  writer.writeFieldStop()
  const message = Buffer.from(writer.getBuffer()).toString('base64')
  return Buffer.from(JSON.stringify({ message })).toString('base64')
}

/**
 * Download one LINE OBS media object.
 *
 * @param client - LINE protocol client.
 * @param options - OBS object options.
 * @param options.messageId - LINE message id.
 * @param options.oid - Object id.
 * @param options.sid - Service namespace.
 * @param options.preview - Whether to fetch the preview object.
 * @returns Downloaded encrypted bytes.
 */
export function downloadLineObsMediaObject(
  client: any,
  options: {
    messageId: string
    oid: string
    preview?: boolean
    sid: string
  },
): Promise<Buffer> {
  const oid = options.preview ? `${options.oid}__ud-preview` : options.oid
  const requestPath = `/r/talk/${options.sid}/${oid}`
  const identity = resolveClientIdentity(client)
  const headers = {
    'User-Agent': identity.userAgent,
    'X-Line-Access': client.authToken,
    'X-Line-Application': identity.lineApp,
    'X-Talk-Meta': buildTalkMeta(options.messageId),
    accept: 'application/x-thrift',
    'accept-encoding': 'gzip',
    'x-lal': 'ja_JP',
    'x-lhm': 'GET',
    'x-lpv': '1',
  }

  return new Promise((resolve, reject) => {
    const request = https.request(
      {
        headers,
        hostname: OBS_HOST,
        method: 'GET',
        path: requestPath,
        port: 443,
        timeout: 30000,
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk) => chunks.push(chunk))
        response.on('end', () => {
          const body = Buffer.concat(chunks)
          if (!response.statusCode || response.statusCode >= 400) {
            reject(
              new Error(
                `LINE OBS download failed: status=${response.statusCode || 'unknown'} bytes=${body.length}`,
              ),
            )
            return
          }
          resolve(body)
        })
      },
    )
    request.on('timeout', () => {
      request.destroy()
      reject(new Error('LINE OBS download timed out'))
    })
    request.on('error', reject)
    request.end()
  })
}

/**
 * Upload one LINE OBS media object (image bytes, or its preview object).
 *
 * Mirrors {@link downloadLineObsMediaObject}'s auth/header scheme, swapped
 * to a POST body upload. Callers are responsible for encrypting `data`
 * (ciphertext‖MAC) before calling this — this function performs no
 * encryption of its own.
 *
 * @param options - OBS object options.
 * @param options.sid - Service namespace (e.g. 'emi' for image).
 * @param options.objectPath - Object path segment (e.g. `reqid-<uuid>`, or `<oid>__ud-preview`).
 * @param options.data - Encrypted bytes to upload as the request body.
 * @param options.mid - Authenticated self MID (sent as X-Line-Mid).
 * @param options.accessToken - Encrypted access token (acquireEncryptedAccessToken, `\x1e`-split index 1); the gateway rejects the plain session JWT.
 * @param options.params - Extra fields merged into the X-Obs-Params header.
 * @param options.lineApp - Session client line application identity.
 * @param options.userAgent - Session client user agent identity.
 * @param options.post - HTTP/2 transport; replaced in tests.
 * @returns The server-assigned object id and content hash.
 */
export async function uploadLineObsMediaObject(options: {
  sid: string
  objectPath: string
  data: Buffer
  mid: string
  accessToken: string
  params?: Record<string, unknown>
  lineApp?: string
  userAgent?: string
  post?: typeof postOverHttp2
}): Promise<{ oid: string; hash: string | null }> {
  assertUploadSize(options.data.length)
  // Uploads POST to the LINE gateway (OBS_UPLOAD_HOST) at /oa/r/talk/{sid}/{oid}
  // — a different host AND route than downloads (obs.line-apps.com /r/talk/...).
  // The gateway requires the encrypted access token (not the session JWT), an
  // application/octet-stream body, AND HTTP/2 (see postOverHttp2). The
  // download-only x-lhm/x-lpv are absent.
  const requestUrl = `https://${OBS_UPLOAD_HOST}/oa/r/talk/${options.sid}/${options.objectPath}`
  // The gateway requires `type` and `name` in X-Obs-Params on EVERY upload,
  // including the preview subresource — a request missing `name` is rejected
  // (400 without name, 503 with neither name nor type). Defaults are supplied
  // here so callers (e.g. the preview upload) need not repeat them; explicit
  // params still override.
  const obsParams = {
    type: 'file',
    ver: '2.0',
    name: randomUUID(),
    ...(options.params ?? {}),
  }
  const headers = {
    'User-Agent': options.userAgent || LINE_APP_CONFIG.userAgent,
    'X-Line-Access': options.accessToken,
    'X-Line-Application': options.lineApp || LINE_APP_CONFIG.lineApp,
    'X-Line-Mid': options.mid,
    'X-Obs-Params': Buffer.from(JSON.stringify(obsParams)).toString('base64'),
    'Content-Type': 'application/octet-stream',
    'x-lal': 'ja_JP',
  }
  const post = options.post ?? postOverHttp2
  const response = await post(requestUrl, headers, options.data)
  if (response.status !== 200 && response.status !== 201) {
    throw new Error(`LINE OBS upload failed: status=${response.status}`)
  }
  const oid = response.headers['x-obs-oid']
  if (typeof oid !== 'string' || !oid) {
    throw new Error(
      `LINE OBS upload succeeded but response is missing x-obs-oid header (status=${response.status})`,
    )
  }
  const hash = response.headers['x-obs-hash']
  return { oid, hash: typeof hash === 'string' ? hash : null }
}
