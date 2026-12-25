import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { type AttentionTier, scoreAttentionBatch } from '../attention/policy.js'
import { isSquareChatMid } from '../line/client/square-service/client.js'
import {
  fetchStickerImage,
  fetchStickerPackageMetaCached,
  localizedStickerTitle,
} from '../line/client/sticker-meta.js'
import { chatEventParticipantMids } from '../line/core/chat-event.js'
import { listConversationSnapshots } from '../line/core/conversation-query.js'
import type { FlexMessageDocument } from '../line/core/flex-message.js'
import { parseMentionRanges } from '../line/core/mention.js'
import { messageTimestamp } from '../line/core/message-box-recency.js'
import {
  formatTimestamp,
  messageAltText,
  messageDisplayText,
  messageFileName,
  messageMediaType,
  messagePlaceholder,
  newestMessageWindow,
  parseEmojiRanges,
  richFields,
  stickerImageUrl,
} from '../line/core/message-content.js'
import { sanitizeMessagePreview } from '../line/core/message-preview.js'
import { resolveContacts, resolveSenderNames } from '../line/core/names.js'
import { LineProtocolService } from '../line/core/service.js'
import { createPhiAccumulator, maskInto } from '../mcp/phi-guard.js'
import { yomiDataPath } from '../util/data-dir.js'

export interface CliConversationJsonItem {
  id: string
  title: string
  lastMessage: string
  timeString: string
  timestamp: number
  unreadCount: number
  isMuted: boolean
  isGroup: boolean
  hasMention: boolean
  pictureUrl: string | null
  isOfficial?: boolean
  attentionScore: number
  attentionTier: AttentionTier
  attentionReason: string
}

type AttentionCacheEntry = {
  score: number
  tier: AttentionTier
  reason: string
  updatedAt: number
}
type AttentionCache = Record<string, AttentionCacheEntry>
const attentionCachePath = yomiDataPath('attention-cache.json')
const ATTENTION_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000
const ATTENTION_CACHE_MAX_ENTRIES = 1000
const ATTENTION_BATCH_SIZE = 32
const ATTENTION_POLICY_VERSION = 5

function attentionSignature(
  item: Pick<
    CliConversationJsonItem,
    'id' | 'lastMessage' | 'isOfficial' | 'isMuted'
  >,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        ATTENTION_POLICY_VERSION,
        item.id,
        item.lastMessage,
        item.isOfficial,
        item.isMuted,
      ]),
    )
    .digest('hex')
}

async function loadAttentionCache(): Promise<AttentionCache> {
  try {
    const cache = JSON.parse(
      await readFile(attentionCachePath, 'utf8'),
    ) as AttentionCache
    const cutoff = Date.now() - ATTENTION_CACHE_TTL_MS
    return Object.fromEntries(
      Object.entries(cache).filter(
        ([, entry]) => (entry.updatedAt || 0) >= cutoff,
      ),
    )
  } catch {
    return {}
  }
}

async function saveAttentionCache(cache: AttentionCache): Promise<void> {
  const bounded = Object.fromEntries(
    Object.entries(cache)
      .sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0))
      .slice(0, ATTENTION_CACHE_MAX_ENTRIES),
  )
  await mkdir(dirname(attentionCachePath), { recursive: true })
  await writeFile(attentionCachePath, JSON.stringify(bounded), { mode: 0o600 })
}

export async function cliClassifyAttentionJson(
  items: CliConversationJsonItem[],
): Promise<
  Array<{
    id: string
    attentionScore: number
    attentionTier: AttentionTier
    attentionReason: string
  }>
> {
  const cache = await loadAttentionCache()
  const batch = items.slice(0, ATTENTION_BATCH_SIZE)
  if (batch.length === 0) return []
  const evaluations = await scoreAttentionBatch(
    batch.map((item) => ({
      id: item.id,
      text: item.lastMessage,
      unreadCount: 0,
      isMuted: item.isMuted,
      isOfficial: item.isOfficial,
      hasMention: item.hasMention,
    })),
  )
  const results = batch.map((item, index) => {
    const result = evaluations[index]
    cache[attentionSignature(item)] = { ...result, updatedAt: Date.now() }
    return {
      id: item.id,
      attentionScore: result.score,
      attentionTier: result.tier,
      attentionReason: result.reason,
    }
  })
  await saveAttentionCache(cache)
  return results
}

export interface CliChatMessageJsonItem {
  id: string
  fromMid: string
  fromName: string
  fromPictureUrl: string | null
  isSelf: boolean
  text: string
  timeString: string
  timestamp: number
  contentType: number
  mediaType: string | null
  mediaUrl: string | null
  actionUrl?: string | null
  flexDocument?: FlexMessageDocument | null
  fileName: string | null
  isDecryptFailure: boolean
  isUnsent: boolean
  mentionRanges: Array<{ location: number; length: number }>
  threadMid?: string | null
  isThreadRoot?: boolean
  threadReplies?: CliChatMessageJsonItem[]
  emojiRanges?: Array<{ location: number; length: number; url: string }>
}

export interface CliStickerPreviewJson {
  stickerId: string
  packageId: string
  data: string
  mimeType: string
}

/** Read-only bridge for the desktop sticker picker. */
export async function cliListStickersJson(
  language = 'zh_TW',
  activeService?: LineProtocolService,
): Promise<any[]> {
  const service = activeService ?? new LineProtocolService()
  if (!activeService && !(await service.resumeSession())) return []
  const owned = await service.listStickerPackages(language)
  return Promise.all(
    owned.map(async (pkg: any) => {
      const packageId = String(pkg.packageId ?? '')
      if (!packageId) return pkg
      const meta = await fetchStickerPackageMetaCached(packageId)
      return {
        ...pkg,
        title: localizedStickerTitle(
          meta?.title,
          language,
          String(pkg.title ?? ''),
        ),
      }
    }),
  )
}

/** Read-only bridge for owned sticker previews; never sends a message. */
export async function cliStickerPreviewsJson(
  packageId: string,
  limit = 12,
  language = 'en',
  activeService?: LineProtocolService,
): Promise<CliStickerPreviewJson[]> {
  if (!packageId) return []
  const service = activeService ?? new LineProtocolService()
  if (!activeService && !(await service.resumeSession())) return []
  // The package must be owned before the public CDN metadata is expanded.
  const owned = await service.listStickerPackages(language)
  if (!owned.some((item: any) => String(item.packageId) === packageId))
    return []
  const meta = await fetchStickerPackageMetaCached(packageId)
  if (!meta) return []
  const result: CliStickerPreviewJson[] = []
  for (const stickerId of meta.stickerIds.slice(0, Math.max(1, limit))) {
    const bytes = await fetchStickerImage(stickerId)
    if (!bytes) continue
    result.push({
      stickerId,
      packageId,
      data: bytes.toString('base64'),
      mimeType: 'image/png',
    })
  }
  return result
}

export async function cliListConversationsJson(
  args: { limit?: number; attentionOnly?: boolean; semantic?: boolean } = {},
  activeService?: LineProtocolService,
): Promise<CliConversationJsonItem[]> {
  const service = activeService ?? new LineProtocolService()
  if (!activeService && !(await service.resumeSession())) return []

  try {
    const snapshots = await listConversationSnapshots(service, {
      limit: args.limit,
      includeSquare: true,
      squareLimit: args.limit ?? 100,
    })
    const conversations: CliConversationJsonItem[] = snapshots.map(
      (snapshot) => {
        const timestamp = snapshot.lastMessageAt
        let preview = snapshot.previewText
        if (!preview) {
          if (snapshot.contentType) {
            preview = messagePlaceholder(snapshot.contentType)
          } else if (snapshot.hasRawText) {
            preview = messagePlaceholder(0, true)
          } else {
            preview = '[yomi:no_message]'
          }
        }
        const defaultTitle = snapshot.isGroup ? '群組對話' : '好友對話'
        return {
          id: snapshot.id,
          title: snapshot.isSquare
            ? (snapshot.name ?? '')
            : snapshot.name || defaultTitle,
          lastMessage: preview.replace(/\n+/g, ' ').trim(),
          timeString: formatTimestamp(timestamp),
          timestamp,
          unreadCount: snapshot.unreadCount,
          isMuted: snapshot.isMuted,
          isGroup: snapshot.isGroup,
          hasMention: false,
          pictureUrl: snapshot.pictureUrl,
          isOfficial: snapshot.isOfficial,
          attentionScore: 0,
          attentionTier: 'pending' as AttentionTier,
          attentionReason: 'pending',
        }
      },
    )

    const cache = await loadAttentionCache()
    const pending: number[] = []
    conversations.forEach((conversation, index) => {
      const cached = cache[attentionSignature(conversation)]
      if (cached) {
        conversation.attentionScore = cached.score
        conversation.attentionTier = cached.tier
        conversation.attentionReason = cached.reason
      } else if (conversation.isMuted || conversation.unreadCount === 0) {
        conversation.attentionScore = conversation.isMuted ? -100 : 0
        conversation.attentionTier = 'filtered'
        conversation.attentionReason = conversation.isMuted ? 'muted' : 'read'
      } else {
        pending.push(index)
        conversation.attentionScore = 0
        conversation.attentionTier = 'pending'
        conversation.attentionReason = 'pending'
      }
    })

    if (args.semantic && pending.length > 0) {
      try {
        const evaluations = await scoreAttentionBatch(
          pending.map((index) => {
            const conversation = conversations[index]
            return {
              id: conversation.id,
              text: conversation.lastMessage,
              unreadCount: 0,
              isMuted: conversation.isMuted,
              isOfficial: conversation.isOfficial,
              hasMention: conversation.hasMention,
            }
          }),
        )
        pending.forEach((conversationIndex, resultIndex) => {
          const conversation = conversations[conversationIndex]
          const result = evaluations[resultIndex]
          cache[attentionSignature(conversation)] = {
            ...result,
            updatedAt: Date.now(),
          }
          conversation.attentionScore = result.score
          conversation.attentionTier = result.tier
          conversation.attentionReason = result.reason
        })
        await saveAttentionCache(cache)
      } catch {
        pending.forEach((index) => {
          conversations[index].attentionReason = 'ai_unavailable'
        })
      }
    }

    // Sort by timestamp descending
    conversations.sort((a, b) => b.timestamp - a.timestamp)

    if (args.attentionOnly) {
      return conversations.filter((c) =>
        ['now', 'today', 'know'].includes(c.attentionTier),
      )
    }

    return conversations
  } catch {
    return []
  }
}

export async function cliGetChatMessagesJson(
  chatId: string,
  count = 30,
  activeService?: LineProtocolService,
): Promise<CliChatMessageJsonItem[]> {
  const service = activeService ?? new LineProtocolService()
  if (!activeService && !(await service.resumeSession())) return []

  try {
    if (isSquareChatMid(chatId)) {
      // Square's small-limit response can be the oldest edge of its server
      // window rather than the newest page. Fetch the protocol's full recent
      // window, normalize by timestamp, then expose the requested tail.
      const squareWindow = await service.client.getSquareChatMessages(
        chatId,
        Math.max(100, count),
      )
      let latestStatusMessage: any = null
      try {
        latestStatusMessage =
          await service.client.getSquareChatLatestMessage(chatId)
      } catch {}
      const combinedWindow = latestStatusMessage
        ? [...squareWindow, latestStatusMessage]
        : squareWindow
      const meaningfulWindow = combinedWindow.filter(
        (message: any) =>
          Number(message.contentType ?? 0) !== 0 ||
          Boolean(sanitizeMessagePreview(message.text)) ||
          Boolean(messageAltText(message.contentMetadata)),
      )
      const messages = newestMessageWindow(meaningfulWindow, count)
      const shapeSquareMessage = (message: any): CliChatMessageJsonItem => ({
        id: message.id,
        fromMid: message.fromMid,
        fromName: message.isSelf ? '我' : message.fromName,
        fromPictureUrl: message.fromPictureUrl,
        isSelf: message.isSelf,
        text:
          (message.contentType === 0
            ? sanitizeMessagePreview(message.text) ||
              messageAltText(message.contentMetadata)
            : '') ||
          (message.contentType ? messagePlaceholder(message.contentType) : ''),
        timeString: formatTimestamp(message.createdTime),
        timestamp: message.createdTime,
        contentType: message.contentType,
        mediaType: messageMediaType(message.contentType),
        mediaUrl:
          message.contentType === 7
            ? stickerImageUrl(message.contentMetadata?.STKID)
            : null,
        actionUrl: null,
        fileName: messageFileName(message),
        isDecryptFailure: false,
        isUnsent: false,
        mentionRanges: [],
        threadMid: message.threadMid,
        isThreadRoot: message.isThreadRoot,
        emojiRanges: parseEmojiRanges(message.contentMetadata || {}),
      })
      return Promise.all(
        messages.map(async (message: any) => {
          const shaped = shapeSquareMessage(message)
          if (!message.isThreadRoot || !message.threadMid) return shaped
          try {
            const threadMessages = await service.client.getSquareChatMessages(
              chatId,
              50,
              message.threadMid,
            )
            shaped.threadReplies = threadMessages
              .filter((reply: any) => reply.id !== message.id)
              .map(shapeSquareMessage)
          } catch {
            shaped.threadReplies = []
          }
          return shaped
        }),
      )
    }
    // Always use the service-owned query boundary here. It opportunistically
    // decrypts E2EE envelopes; reading service.client directly leaves media
    // messages with contentType=0 and opaque text, which makes image/file
    // rendering look empty even though LINE returned the message.
    const rawMessages = await service.getRecentMessages(chatId, count)
    const mids = Array.from(
      new Set(
        rawMessages
          .flatMap((message: any) => [
            message.from,
            ...chatEventParticipantMids(message),
          ])
          .filter(Boolean),
      ),
    )
    const userMids = Array.from(
      new Set(mids.filter((m: string) => m.startsWith('u'))),
    )
    const contactMap = await resolveContacts(service, userMids)
    const names = await resolveSenderNames(service, mids)

    const selfMid = service.profile?.mid
    const selfName = service.profile?.displayName || '我'
    const selfPicPath = service.profile?.picturePath
    const selfPicUrl = selfPicPath
      ? `https://obs.line-scdn.net/${selfPicPath.replace(/^\/+/, '')}`
      : null

    const formatted: CliChatMessageJsonItem[] = rawMessages.map((m: any) => {
      const isSelf = m.from === selfMid
      const fromName = isSelf ? selfName : names.get(m.from) || '成員'
      const contact = contactMap.get(m.from)
      const picPath = isSelf ? selfPicPath : contact?.picturePath
      const fromPictureUrl = isSelf
        ? selfPicUrl
        : picPath
          ? `https://obs.line-scdn.net/${picPath.replace(/^\/+/, '')}`
          : null

      const contentType = Number(m.contentType || 0)
      const metadata = m.contentMetadata || {}
      const stickerId = metadata.STKID || metadata.stickerId
      const rich =
        contentType === 17 || contentType === 22 ? richFields(m) : null

      return {
        id: String(m.id),
        fromMid: m.from || '',
        fromName,
        fromPictureUrl,
        isSelf,
        text: messageDisplayText(m, { isSelf, names }),
        timeString: formatTimestamp(messageTimestamp(m)),
        timestamp: messageTimestamp(m),
        contentType,
        mediaType: messageMediaType(contentType),
        mediaUrl:
          rich?.mediaUrl || (stickerId ? stickerImageUrl(stickerId) : null),
        actionUrl: rich?.actionUrl || null,
        flexDocument: rich?.flexDocument || null,
        fileName: messageFileName(m),
        isDecryptFailure: Boolean(m.e2eeDecryptFailure),
        isUnsent: metadata.UNSENT === 'true',
        mentionRanges: parseMentionRanges(metadata),
        emojiRanges: parseEmojiRanges(metadata),
      }
    })

    // Chronological order (oldest to newest) for chat bubble view
    formatted.sort((a, b) => a.timestamp - b.timestamp)
    return formatted
  } catch {
    return []
  }
}

export async function cliMarkReadJson(
  chatId: string,
  messageId?: string,
  activeService?: LineProtocolService,
): Promise<{ success: boolean; marked: boolean }> {
  const service = activeService ?? new LineProtocolService()
  if (!activeService && !(await service.resumeSession())) {
    return { success: false, marked: false }
  }

  try {
    const res = await service.markChatRead(chatId, messageId)
    return { success: true, marked: res.marked }
  } catch {
    return { success: false, marked: false }
  }
}

export async function cliRecentSummary(
  activeService?: LineProtocolService,
): Promise<string> {
  const service = activeService ?? new LineProtocolService()
  if (!activeService && !(await service.resumeSession())) {
    return '【LINE 狀態】尚未連線或憑證已過期，請先於選單列重新登入。'
  }

  try {
    const snapshots = await listConversationSnapshots(service, {
      limit: 12,
      includeSquare: true,
      squareLimit: 12,
    })
    const name = service.profile?.displayName || 'LINE User'
    let output = `【LINE 即時訊息摘要 — ${name}】\n• 加密狀態：Letter-Sealing (E2EE) 已解密安全連線\n\n`
    const acc = createPhiAccumulator()
    const chats = snapshots.map((snapshot) => ({
      name: maskInto(
        acc,
        snapshot.name || (snapshot.isGroup ? '群組對話' : '好友對話'),
      ),
      unread: snapshot.unreadCount,
      preview: maskInto(
        acc,
        snapshot.previewText
          ? snapshot.previewText.replace(/\n+/g, ' ').trim()
          : '(無文字或貼圖/媒體)',
      ),
    }))

    if (chats.length > 0) {
      chats.forEach((chat) => {
        const unreadBadge =
          chat.unread > 0 ? ` 🔴 **[未讀 ${chat.unread} 則]**` : ''
        output += `• **${chat.name}**${unreadBadge}\n  ↳ 「${chat.preview}」\n\n`
      })
    } else {
      output += '目前沒有最近的聊天室紀錄。\n'
    }

    return output.trim()
  } catch (err: any) {
    return `查詢 LINE 訊息時發生錯誤：${err.message || String(err)}`
  }
}
