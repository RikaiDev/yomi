/**
 * Single implementation of the desktop bridge commands.
 *
 * The daemon runs these against its one long-lived LINE session, and run.mjs
 * runs the exact same function locally only when no bridge-capable daemon is
 * available. Before, every desktop action spawned a new Node process, built a
 * second LineProtocolService, and paid another resumeSession() before doing
 * the same work the daemon had already loaded.
 */

import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { scanAmbientObservations } from '../ambient/ambient-observer.js'
import {
  cliClassifyAttentionJson,
  cliGetChatMessagesJson,
  cliListConversationsJson,
  cliListStickersJson,
  cliMarkReadJson,
  cliRecentSummary,
  cliStickerPreviewsJson,
} from '../cli/query.js'
import { buildMentionMetadata } from '../line/core/mention.js'
import { LineProtocolService } from '../line/core/service.js'
import { fetchLineMessageMedia } from '../mcp/media.js'
import type { BridgeOptions, BridgeResult } from './contract.js'

const DISCONNECTED_SUMMARY =
  '【LINE 狀態】尚未連線或憑證已過期，請先於選單列重新登入。'

function jsonStdout(value: unknown): string {
  return `${JSON.stringify(value)}\n`
}

function ok(stdout = ''): BridgeResult {
  return { stdout, stderr: '', exitCode: 0 }
}

function fail(message: string, exitCode = 1): BridgeResult {
  return {
    stdout: '',
    stderr: message.endsWith('\n') ? message : `${message}\n`,
    exitCode,
  }
}

function failJson(value: unknown, exitCode = 1): BridgeResult {
  return fail(JSON.stringify(value), exitCode)
}

function isConnected(service: LineProtocolService | undefined): boolean {
  return Boolean(service?.client) && !service?.loginRequired
}

function sessionDisabled(service: LineProtocolService | undefined): {
  connected: false
  reason: string
} {
  return {
    connected: false,
    reason: service?.loginReason ?? 'unavailable',
  }
}

async function execute(
  service: LineProtocolService | undefined,
  command: string,
  args: string[],
  options: BridgeOptions,
): Promise<BridgeResult> {
  if (command === 'attention-classify') {
    let items: any[] = []
    try {
      items = JSON.parse(options.stdin || '[]')
    } catch (error: any) {
      return failJson({ error: error?.message ?? String(error) })
    }
    return ok(jsonStdout(await cliClassifyAttentionJson(items)))
  }

  if (!service) {
    return failJson({ error: 'LINE service unavailable' })
  }

  switch (command) {
    case 'chats':
    case 'conversations': {
      if (!isConnected(service)) return ok(jsonStdout([]))
      const limit =
        args[0] && args[0] !== 'all' ? parseInt(args[0], 10) : undefined
      const attentionOnly = args.includes('--attention-only')
      const semantic = args.includes('--semantic')
      const json = await cliListConversationsJson(
        { limit, attentionOnly, semantic },
        service,
      )
      return ok(jsonStdout(json))
    }
    case 'desktop-inbox': {
      if (!isConnected(service)) {
        return ok(
          jsonStdout({
            session: sessionDisabled(service),
            chats: [],
          }),
        )
      }
      const chats = await cliListConversationsJson({}, service)
      return ok(
        jsonStdout({
          session: { connected: true, reason: null },
          chats,
        }),
      )
    }
    case 'desktop-startup-messages': {
      const chatIds = args.filter(Boolean)
      if (!isConnected(service)) {
        return ok(
          jsonStdout({
            session: sessionDisabled(service),
            messages: {},
          }),
        )
      }
      const messages: Record<string, any[]> = {}
      for (const chatId of chatIds) {
        messages[chatId] = await cliGetChatMessagesJson(chatId, 40, service)
      }
      return ok(
        jsonStdout({
          session: { connected: true, reason: null },
          messages,
        }),
      )
    }
    case 'messages':
    case 'chat-messages': {
      const chatId = args[0]
      const count = args[1] ? parseInt(args[1], 10) : 30
      if (!chatId) return failJson({ error: 'chatId required' })
      if (!isConnected(service)) return ok(jsonStdout([]))
      const json = await cliGetChatMessagesJson(chatId, count, service)
      return ok(jsonStdout(json))
    }
    case 'rich-menu': {
      const chatId = args[0]
      if (!chatId) return failJson({ error: 'chatId required' })
      if (!isConnected(service)) return fail('', 1)
      const menu = await service.client.getBuddyRichMenu(chatId)
      return ok(jsonStdout(menu))
    }
    case 'list-stickers': {
      const language = args[0] || 'zh_TW'
      if (!isConnected(service)) return ok(jsonStdout([]))
      const result = await cliListStickersJson(language, service)
      return ok(jsonStdout(result))
    }
    case 'sticker-previews': {
      const packageId = args[0]
      const limit = args[1] ? parseInt(args[1], 10) : 12
      const language = args[2] || 'en'
      if (!packageId) return failJson({ error: 'packageId required' })
      if (!isConnected(service)) return ok(jsonStdout([]))
      const result = await cliStickerPreviewsJson(
        packageId,
        limit,
        language,
        service,
      )
      return ok(jsonStdout(result))
    }
    case 'send-sticker': {
      const chatId = args[0]
      const stickerId = args[1]
      const packageId = args[2]
      const version = args[3] || '1'
      if (!chatId || !stickerId || !packageId) {
        return failJson({ error: 'chatId, stickerId and packageId required' })
      }
      if (!isConnected(service)) return fail('', 1)
      const sent = await service.sendSticker(
        chatId,
        stickerId,
        packageId,
        version,
      )
      return ok(
        jsonStdout({
          sent: true,
          messageId: sent?.id ?? sent?.messageId ?? null,
        }),
      )
    }
    case 'send-message': {
      const chatId = args[0]
      const text = args.slice(1).join(' ').trim()
      if (!chatId || !text) {
        return failJson({ error: 'chatId and text required' })
      }
      if (!isConnected(service)) return fail('', 1)
      const targets = options.mentions ?? []
      const mentions = targets.flatMap(({ mid, name }) => {
        const start = text.indexOf(`@${name}`)
        return start < 0 ? [] : [{ mid, start, end: start + name.length + 1 }]
      })
      const metadata = mentions.length
        ? { MENTION: buildMentionMetadata(text, mentions) }
        : undefined
      const sent = await service.sendMessage(chatId, text, metadata)
      return ok(
        jsonStdout({
          sent: true,
          messageId: sent?.id ?? sent?.messageId ?? null,
        }),
      )
    }
    case 'unsend-message':
    case 'unsend': {
      const messageId = args[0]
      if (!messageId) return failJson({ error: 'messageId required' })
      if (!isConnected(service)) return fail('', 1)
      try {
        const res = await service.unsendMessage(messageId)
        return ok(
          jsonStdout({
            unsent: true,
            messageId,
            ...res,
          }),
        )
      } catch (err: any) {
        return failJson({ error: err?.message || String(err) })
      }
    }
    case 'send-image': {
      const chatId = args[0]
      const imagePath = args[1]
      if (!chatId || !imagePath) {
        return failJson({ error: 'chatId and imagePath required' })
      }
      if (!isConnected(service)) return fail('', 1)
      const bytes = await readFile(imagePath)
      if (bytes.length === 0) return failJson({ error: 'image is empty' })
      const sent = await service.sendImage(chatId, bytes, basename(imagePath))
      return ok(
        jsonStdout({
          sent: true,
          messageId: sent?.messageId ?? sent?.id ?? null,
          oid: sent?.oid ?? null,
        }),
      )
    }
    case 'send-file': {
      const chatId = args[0]
      const filePath = args[1]
      if (!chatId || !filePath) {
        return failJson({ error: 'chatId and filePath required' })
      }
      if (!isConnected(service)) return fail('', 1)
      const bytes = await readFile(filePath)
      if (bytes.length === 0) return failJson({ error: 'file is empty' })
      const sent = await service.sendFile(chatId, bytes, basename(filePath))
      return ok(
        jsonStdout({
          sent: true,
          messageId: sent?.messageId ?? sent?.id ?? null,
          oid: sent?.oid ?? null,
        }),
      )
    }
    case 'send-audio': {
      const chatId = args[0]
      const filePath = args[1]
      const fileName = args[2]
      if (!chatId || !filePath) {
        return failJson({ error: 'chatId and filePath required' })
      }
      if (!isConnected(service)) return fail('', 1)
      const bytes = await readFile(filePath)
      if (bytes.length === 0) return failJson({ error: 'audio is empty' })
      const sent = await service.sendAudio(
        chatId,
        bytes,
        fileName || basename(filePath),
      )
      return ok(
        jsonStdout({
          sent: true,
          messageId: sent?.messageId ?? sent?.id ?? null,
          oid: sent?.oid ?? null,
        }),
      )
    }
    case 'media-preview': {
      const chatId = args[0]
      const messageId = args[1]
      if (!chatId || !messageId) {
        return failJson({ error: 'chatId and messageId required' })
      }
      if (!isConnected(service)) return fail('', 1)
      const result = await fetchLineMessageMedia(
        service,
        chatId,
        messageId,
        args[2] !== 'original',
      )
      if (args.includes('--file-output')) {
        const directory = await mkdtemp(join(tmpdir(), 'yomi-media-'))
        const filePath = join(directory, 'payload')
        await writeFile(filePath, result.bytes, { mode: 0o600 })
        return ok(
          jsonStdout({
            filePath,
            mimeType: result.mimeType,
            fileName: result.fileName ?? null,
          }),
        )
      }
      return ok(
        jsonStdout({
          data: result.bytes.toString('base64'),
          mimeType: result.mimeType,
          fileName: result.fileName ?? null,
        }),
      )
    }
    case 'mark-read': {
      const chatId = args[0]
      const msgId = args[1]
      if (!chatId) return failJson({ error: 'chatId required' })
      const res = await cliMarkReadJson(chatId, msgId, service)
      return ok(jsonStdout(res))
    }
    case 'set-chat-muted': {
      const chatId = args[0]
      const disabled = args[1] === 'true'
      if (!chatId?.startsWith('u') || !['true', 'false'].includes(args[1])) {
        return failJson({ error: '1:1 chatId and true|false required' })
      }
      if (!isConnected(service)) return fail('', 1)
      await service.client.updateContactNotificationDisabled(chatId, disabled)
      return ok(jsonStdout({ success: true, chatId, isMuted: disabled }))
    }
    case 'summary':
    case 'recent':
    case 'query': {
      if (!isConnected(service)) return ok(`${DISCONNECTED_SUMMARY}\n`)
      const summary = await cliRecentSummary(service)
      return ok(`${summary}\n`)
    }
    case 'ambient-observe': {
      const since = args[0] ? Number(args[0]) : undefined
      if (!isConnected(service)) {
        return failJson({ error: 'LINE session unavailable' })
      }
      const report = await scanAmbientObservations(
        Number.isFinite(since) ? since : undefined,
        Date.now(),
        service,
      )
      return ok(jsonStdout({ ...report, workItems: [] }))
    }
    default:
      return failJson({ error: `Unknown bridge command: ${command}` })
  }
}

/** Execute one bridge command against a prepared service (daemon path). */
export async function executeBridgeCommand(
  service: LineProtocolService | undefined,
  command: string,
  args: string[],
  options: BridgeOptions = {},
): Promise<BridgeResult> {
  try {
    return await execute(service, command, args, options)
  } catch (error: any) {
    return failJson({ error: error?.message ?? String(error) })
  }
}

/**
 * Execute one bridge command in a standalone process (no daemon available).
 * Creates and resumes exactly one service for the whole command, mirroring
 * the old run.mjs behavior while keeping the implementation in one place.
 */
export async function executeBridgeCommandLocal(
  command: string,
  args: string[],
  options: BridgeOptions = {},
): Promise<BridgeResult> {
  if (command === 'attention-classify') {
    return executeBridgeCommand(undefined, command, args, options)
  }
  const service = new LineProtocolService()
  try {
    await service.resumeSession()
  } catch {}
  return executeBridgeCommand(service, command, args, options)
}
