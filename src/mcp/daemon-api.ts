/**
 * HTTP routes behind the desktop daemon command API (/api/v1/*).
 *
 * The daemon owns authentication and the localhost Host/Origin guard before
 * calling in here; these handlers own only request parsing and the mapping to
 * the same bridge command implementation and login sequence the CLI uses.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { Readable } from 'node:stream'
import { executeBridgeCommand } from '../bridge/commands.js'
import {
  type BridgeOptions,
  bridgeOptionsFromEnvironment,
  isBridgeCommand,
} from '../bridge/contract.js'
import type { BridgeEvent, BridgeEventHub } from '../bridge/events.js'
import { runPwlessLogin } from '../cli/login.js'
import { normalizePhoneInput } from '../line/auth/phone-region.js'
import type { LineProtocolService } from '../line/core/service.js'
import { createCliLogger } from '../util/log.js'
import type { fetchLineMessageMedia } from './media.js'

const log = createCliLogger('YomiDaemon')
const MAX_COMMAND_JSON_BYTES = 8 * 1024 * 1024
const MAX_COMMAND_MULTIPART_BYTES = 64 * 1024 * 1024
const SSE_KEEPALIVE_MS = 15_000

export interface DaemonApiContext {
  service: LineProtocolService
  eventHub: BridgeEventHub
  mediaFetcher: typeof fetchLineMessageMedia
  sseResponses: Set<ServerResponse>
  /** Called after a login succeeds so a daemon without capture starts it. */
  onSessionEstablished?: () => void
}

class ApiInputError extends Error {}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  if (res.writableEnded) return
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(value))
}

async function readBody(req: IncomingMessage, limit: number): Promise<string> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > limit) throw new ApiInputError('request body too large')
    chunks.push(buf)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function parseStringArgs(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string')
}

function parseMentions(value: unknown): BridgeOptions['mentions'] {
  if (!Array.isArray(value)) return undefined
  return value.filter(
    (item: any): item is { mid: string; name: string } =>
      typeof item?.mid === 'string' && typeof item?.name === 'string',
  )
}

interface ParsedCommandRequest {
  args: string[]
  stdin?: string
  environment: Record<string, string | undefined>
  optionsPayload: Record<string, any>
  uploads: Array<{ name: string; bytes: Uint8Array }>
}

async function parseMultipart(
  req: IncomingMessage,
  url: URL,
  headers: Headers,
): Promise<ParsedCommandRequest> {
  const webReq = new Request(url, {
    method: req.method,
    headers,
    body: Readable.toWeb(req),
    duplex: 'half',
  })
  let form: FormData
  try {
    form = await webReq.formData()
  } catch {
    throw new ApiInputError('invalid multipart body')
  }
  const argsRaw = form.get('args')
  let args: string[] = []
  if (typeof argsRaw === 'string' && argsRaw.trim()) {
    try {
      args = parseStringArgs(JSON.parse(argsRaw))
    } catch {
      throw new ApiInputError('invalid args field')
    }
  }
  const optionsRaw = form.get('options')
  let optionsPayload: Record<string, any> = {}
  if (typeof optionsRaw === 'string' && optionsRaw.trim()) {
    try {
      const parsed = JSON.parse(optionsRaw)
      if (parsed && typeof parsed === 'object') optionsPayload = parsed
    } catch {
      throw new ApiInputError('invalid options field')
    }
  }
  const environmentRaw = form.get('environment')
  let environment: Record<string, string | undefined> = {}
  if (typeof environmentRaw === 'string' && environmentRaw.trim()) {
    try {
      const parsed = JSON.parse(environmentRaw)
      if (parsed && typeof parsed === 'object') {
        environment = Object.fromEntries(
          Object.entries(parsed).filter(
            (entry): entry is [string, string] => typeof entry[1] === 'string',
          ),
        )
      }
    } catch {
      throw new ApiInputError('invalid environment field')
    }
  }
  const uploads: Array<{ name: string; bytes: Uint8Array }> = []
  for (const value of form.getAll('files')) {
    if (typeof value === 'string') continue
    const name =
      typeof (value as any).name === 'string' ? (value as any).name : 'file'
    const bytes = new Uint8Array(await (value as any).arrayBuffer())
    uploads.push({ name, bytes })
  }
  const stdinRaw = form.get('stdin')
  const inputBase64 = form.get('inputBase64')
  const stdin =
    typeof stdinRaw === 'string'
      ? stdinRaw
      : typeof inputBase64 === 'string'
        ? Buffer.from(inputBase64, 'base64').toString('utf8')
        : undefined
  return { args, stdin, environment, optionsPayload, uploads }
}

async function parseJsonCommand(
  req: IncomingMessage,
): Promise<ParsedCommandRequest> {
  const raw = await readBody(req, MAX_COMMAND_JSON_BYTES)
  let payload: any = {}
  try {
    payload = raw.trim() ? JSON.parse(raw) : {}
  } catch {
    throw new ApiInputError('invalid JSON body')
  }
  if (!payload || typeof payload !== 'object') {
    throw new ApiInputError('invalid JSON body')
  }
  const environment =
    payload.environment && typeof payload.environment === 'object'
      ? Object.fromEntries(
          Object.entries(payload.environment).filter(
            (entry): entry is [string, string] => typeof entry[1] === 'string',
          ),
        )
      : {}
  const stdin =
    typeof payload.stdin === 'string'
      ? payload.stdin
      : typeof payload.inputBase64 === 'string'
        ? Buffer.from(payload.inputBase64, 'base64').toString('utf8')
        : undefined
  return {
    args: parseStringArgs(payload.args),
    stdin,
    environment,
    optionsPayload:
      payload.options && typeof payload.options === 'object'
        ? payload.options
        : {},
    uploads: [],
  }
}

async function materializeUploads(
  uploads: Array<{ name: string; bytes: Uint8Array }>,
): Promise<{ dir: string | null; paths: string[] }> {
  if (uploads.length === 0) return { dir: null, paths: [] }
  const dir = await mkdtemp(join(tmpdir(), 'yomi-command-'))
  const paths: string[] = []
  for (let index = 0; index < uploads.length; index++) {
    const upload = uploads[index]
    const base = basename(upload.name || 'file')
    const safeName = !base || base === '.' || base === '..' ? 'file' : base
    const fileDir = join(dir, String(index))
    await mkdir(fileDir, { recursive: true })
    const filePath = join(fileDir, safeName)
    await writeFile(filePath, Buffer.from(upload.bytes), { mode: 0o600 })
    paths.push(filePath)
  }
  return { dir, paths }
}

function sessionPayload(service: LineProtocolService): Record<string, unknown> {
  const profile = service.profile
  const connected = Boolean(service.client) && !service.loginRequired
  const picturePath =
    typeof profile?.picturePath === 'string'
      ? profile.picturePath.replace(/^\/+/, '')
      : null
  return {
    connected,
    mid: profile?.mid ?? null,
    displayName: profile?.displayName ?? null,
    pictureUrl: picturePath
      ? `https://obs.line-scdn.net/${picturePath}`
      : (profile?.pictureUrl ?? null),
    statusMessage: profile?.statusMessage ?? null,
    reason: connected ? null : (service.loginReason ?? 'unavailable'),
  }
}

function writeSseEvent(
  res: ServerResponse,
  event: string,
  data: unknown,
): void {
  if (res.writableEnded) return
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

function ssePayloadFor(event: BridgeEvent): {
  event: string
  data: unknown
} {
  switch (event.type) {
    case 'message':
      return {
        event: 'message',
        data: { chatId: event.chatId, message: event.message },
      }
    case 'operation':
      return { event: 'operation', data: event.operation }
    case 'session':
      return {
        event: 'session',
        data: { connected: event.connected, reason: event.reason },
      }
  }
}

async function handleCommand(
  req: IncomingMessage,
  res: ServerResponse,
  command: string,
  url: URL,
  context: DaemonApiContext,
): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'POST only' })
    return
  }
  const contentType = String(req.headers['content-type'] || '').toLowerCase()
  const headers = new Headers()
  for (const [key, value] of Object.entries(req.headers)) {
    if (value) {
      headers.set(key, Array.isArray(value) ? value.join(', ') : value)
    }
  }
  let tempDir: string | null = null
  try {
    if (
      contentType.startsWith('multipart/form-data') &&
      Number(req.headers['content-length'] || 0) > MAX_COMMAND_MULTIPART_BYTES
    ) {
      throw new ApiInputError('request body too large')
    }
    const parsed = contentType.startsWith('multipart/form-data')
      ? await parseMultipart(req, url, headers)
      : await parseJsonCommand(req)
    const materialized = await materializeUploads(parsed.uploads)
    tempDir = materialized.dir
    let fileIndex = 0
    const args = parsed.args.map((arg) => {
      if (arg === '@file' && fileIndex < materialized.paths.length) {
        return materialized.paths[fileIndex++]
      }
      return arg
    })
    if (fileIndex !== materialized.paths.length || args.includes('@file')) {
      throw new ApiInputError('each @file argument needs one uploaded file')
    }
    const options: BridgeOptions = {
      ...bridgeOptionsFromEnvironment(parsed.environment),
    }
    if (typeof parsed.optionsPayload.stdin === 'string') {
      options.stdin = parsed.optionsPayload.stdin
    }
    const mentions = parseMentions(parsed.optionsPayload.mentions)
    if (mentions) options.mentions = mentions
    if (typeof parsed.stdin === 'string') options.stdin = parsed.stdin

    const startedAt = Date.now()
    const result = await executeBridgeCommand(
      context.service,
      command,
      args,
      options,
    )
    log.info('daemon.command', {
      command,
      elapsed_ms: Date.now() - startedAt,
      exit_code: result.exitCode,
    })
    sendJson(res, 200, result)
  } catch (error: any) {
    if (error instanceof ApiInputError) {
      sendJson(res, error.message === 'request body too large' ? 413 : 400, {
        error: error.message,
      })
    } else {
      sendJson(res, 500, { error: error?.message ?? String(error) })
    }
  } finally {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {})
    }
  }
}

async function handleMedia(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  context: DaemonApiContext,
): Promise<void> {
  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'GET only' })
    return
  }
  const chatId = url.searchParams.get('chatId') || ''
  const messageId = url.searchParams.get('messageId') || ''
  if (!chatId || !messageId) {
    sendJson(res, 400, { error: 'chatId and messageId required' })
    return
  }
  if (!context.service.client || context.service.loginRequired) {
    sendJson(res, 503, { error: 'LINE session unavailable' })
    return
  }
  const original = url.searchParams.get('original')
  const preview = !(original === '1' || original === 'true')
  try {
    const media = await context.mediaFetcher(
      context.service as any,
      chatId,
      messageId,
      preview,
    )
    const headers: Record<string, string | number> = {
      'content-type': media.mimeType || 'application/octet-stream',
      'content-length': media.bytes.length,
      'cache-control': 'no-store',
    }
    if (media.fileName) {
      headers['x-yomi-file-name'] = encodeURIComponent(media.fileName)
    }
    res.writeHead(200, headers)
    res.end(media.bytes)
  } catch (error: any) {
    sendJson(res, 500, { error: error?.message ?? String(error) })
  }
}

function handleEvents(
  req: IncomingMessage,
  res: ServerResponse,
  context: DaemonApiContext,
): void {
  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'GET only' })
    return
  }
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  context.sseResponses.add(res)
  res.write('retry: 3000\n\n')
  writeSseEvent(res, 'session', context.eventHub.sessionState())
  const unsubscribe = context.eventHub.subscribe((event) => {
    const payload = ssePayloadFor(event)
    writeSseEvent(res, payload.event, payload.data)
  })
  const keepalive = setInterval(() => {
    if (!res.writableEnded) res.write(': ping\n\n')
  }, SSE_KEEPALIVE_MS)
  keepalive.unref?.()
  const cleanup = () => {
    clearInterval(keepalive)
    unsubscribe()
    context.sseResponses.delete(res)
  }
  req.once('close', cleanup)
  res.once('close', cleanup)
}

async function handleLogin(
  req: IncomingMessage,
  res: ServerResponse,
  context: DaemonApiContext,
): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'POST only' })
    return
  }
  let payload: any
  try {
    const raw = await readBody(req, 1024 * 1024)
    payload = raw.trim() ? JSON.parse(raw) : {}
  } catch (error: any) {
    if (error instanceof ApiInputError) {
      sendJson(res, 413, { error: error.message })
    } else {
      sendJson(res, 400, { error: 'invalid JSON body' })
    }
    return
  }
  const method = payload?.method === undefined ? 'phone' : payload.method
  if (method !== 'phone') {
    sendJson(res, 400, { error: 'only phone login is supported' })
    return
  }
  const identity =
    payload?.identity === 'primary'
      ? ('primary' as const)
      : ('secondary' as const)
  const rawPhone =
    typeof payload?.phone === 'string' ? payload.phone.trim() : ''
  const region =
    typeof payload?.region === 'string' && payload.region
      ? payload.region
      : undefined
  const normalized = normalizePhoneInput(rawPhone, null, region)
  if ('error' in normalized) {
    sendJson(res, 400, { error: normalized.error })
    return
  }
  res.writeHead(200, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-cache',
    'x-accel-buffering': 'no',
  })
  const writeLine = (line: string) => {
    if (!res.writableEnded) res.write(`${line}\n`)
  }
  try {
    const result = await runPwlessLogin(
      context.service,
      identity,
      normalized.phone,
      normalized.region,
      {
        onPin: (pin) => writeLine(`[Yomi] PIN: ${pin}`),
        onWaitingBiometric: () =>
          writeLine('[Yomi] Waiting for you to approve on your primary phone.'),
      },
    )
    writeLine(
      `[Yomi] Login successful. mid=${result.mid ?? 'unknown'} displayName=${result.displayName ?? 'unknown'}`,
    )
    context.onSessionEstablished?.()
  } catch (error: any) {
    writeLine(`[Yomi] Login failed: ${error?.message ?? String(error)}`)
  } finally {
    if (!res.writableEnded) res.end()
  }
}

/**
 * Dispatch one /api/v1/* request. Authentication and the loopback Host/Origin
 * guard have already run in the daemon request handler.
 */
export async function handleDaemonApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  context: DaemonApiContext,
): Promise<void> {
  if (url.pathname.startsWith('/api/v1/commands/')) {
    let command = ''
    try {
      command = decodeURIComponent(
        url.pathname.slice('/api/v1/commands/'.length),
      )
    } catch {
      command = ''
    }
    if (!command || !isBridgeCommand(command)) {
      sendJson(res, 400, { error: 'command not allowed' })
      return
    }
    await handleCommand(req, res, command, url, context)
    return
  }
  if (url.pathname === '/api/v1/media') {
    await handleMedia(req, res, url, context)
    return
  }
  if (url.pathname === '/api/v1/events') {
    handleEvents(req, res, context)
    return
  }
  if (url.pathname === '/api/v1/session') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'GET only' })
      return
    }
    sendJson(res, 200, sessionPayload(context.service))
    return
  }
  if (url.pathname === '/api/v1/login') {
    await handleLogin(req, res, context)
    return
  }
  sendJson(res, 404, { error: 'unknown api route' })
}
