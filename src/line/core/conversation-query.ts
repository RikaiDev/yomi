/**
 * Single owner for the conversation list ("inbox") facts.
 *
 * Both MCP `list_conversations` and the desktop bridge render the same
 * conversations from this module. Before, each path fetched boxes, contacts,
 * names, and fallback last messages independently and drifted in which fields
 * and decrypt fallbacks they used. This module owns the proving order:
 * checkpoint → message boxes → last-message fallback → Square hydration →
 * names/contacts → sorted snapshots.
 */

import {
  boxActivity,
  latestMessage,
  listBoxesByRecency,
  messageTimestamp,
  revisionCacheTtlMs,
} from './message-box-recency.js'
import {
  callHistoryPreview,
  isRenderableSquareMessage,
  isRichContentType,
  messageAltText,
  richFields,
  squareMessageContent,
} from './message-content.js'
import { sanitizeMessagePreview } from './message-preview.js'
import { decryptLineMessage } from './message-query-service.js'
import { resolveContacts, resolveConversationNames } from './names.js'
import type { LineProtocolService } from './service.js'

export interface ConversationSnapshot {
  id: string
  /** Resolved display name, or null when the provider returned none. */
  name: string | null
  /** Sanitized plain preview text (empty when there is no text preview). */
  previewText: string
  /** Whether the raw last message carried a text field (even E2EE-wrapped). */
  hasRawText: boolean
  /** Whether a last message object exists at all (for provider fallbacks). */
  hasMessage: boolean
  /** LINE content type of the last message, or null when absent. */
  contentType: number | null
  /** Last activity timestamp in epoch milliseconds. */
  lastMessageAt: number
  unreadCount: number
  isMuted: boolean
  isGroup: boolean
  isOfficial: boolean
  pictureUrl: string | null
  isSquare: boolean
  lastSenderName: string | null
}

export interface ListConversationOptions {
  /** Keep the most recently active N conversations (all when omitted). */
  limit?: number
  includeSquare?: boolean
  squareLimit?: number
}

interface RecentFetchCache {
  revision: number
  byKey: Map<string, any | null>
}

const recentFetchCache = new WeakMap<object, RecentFetchCache>()

/**
 * Advance the stored sync checkpoint once for a standalone process that is not
 * already running the capture poll loop.
 *
 * A daemon owned by capture polling must not call syncLongPoll here: a second
 * concurrent sync races the poll for the same operations, and the handler
 * discards the operations it wins. When polling is active the client's
 * revision is already current.
 */
export async function syncConversationCheckpoint(
  service: LineProtocolService,
): Promise<void> {
  if (service.captureOwner || service.client?.polling) {
    return
  }
  try {
    await service.client.syncLongPoll(50, 1000)
    await service.sessionState?.setRevisions?.(
      Number(service.client.revision || 0),
      Number(service.client.globalRevision || 0),
      Number(service.client.individualRevision || 0),
    )
  } catch {}
}

async function latestMessageForBox(
  service: LineProtocolService,
  box: any,
  initial: any | null,
): Promise<any | null> {
  let lastMsg = initial
  const cursorTime = Number(box.lastDeliveredMessageId?.deliveredTime || 0)
  if (!box.id || (lastMsg && messageTimestamp(lastMsg) >= cursorTime)) {
    return lastMsg
  }
  const revision = Number(service.client?.revision)
  const cacheable = Number.isFinite(revision) && revision >= 0
  const key = `${box.id}|${cursorTime}`
  let cache: RecentFetchCache | undefined
  if (cacheable) {
    cache = recentFetchCache.get(service)
    if (!cache || cache.revision !== revision) {
      cache = { revision, byKey: new Map() }
      recentFetchCache.set(service, cache)
    }
    if (cache.byKey.has(key)) {
      return cache.byKey.get(key) ?? null
    }
  }
  try {
    const recent = await service.getRecentMessages(box.id, 1)
    const candidate = latestMessage(recent)
    if (
      candidate &&
      (!lastMsg || messageTimestamp(candidate) >= messageTimestamp(lastMsg))
    ) {
      lastMsg = candidate
    }
  } catch {}
  if (cache) {
    cache.byKey.set(key, lastMsg ?? null)
  }
  return lastMsg
}

async function buildBoxSnapshot(
  service: LineProtocolService,
  box: any,
): Promise<ConversationSnapshot> {
  const initialLast = latestMessage(box.lastMessages)
  const lastMsg = await latestMessageForBox(service, box, initialLast)
  let previewText = ''
  let contentType: number | null = null
  if (lastMsg) {
    contentType = Number(lastMsg.contentType ?? 0)
    const rich = isRichContentType(contentType) ? richFields(lastMsg) : null
    previewText =
      contentType === 6
        ? callHistoryPreview(
            lastMsg.text,
            lastMsg.from === service.profile?.mid,
          )
        : rich?.altText ||
          messageAltText(lastMsg.contentMetadata) ||
          sanitizeMessagePreview(lastMsg.text)
    if (!previewText) {
      try {
        const decrypted = await decryptLineMessage(
          service.e2eeManager,
          lastMsg,
          box.id,
        )
        previewText = sanitizeMessagePreview(decrypted?.text)
      } catch {}
    }
  }
  const isGroup = Boolean(box.id?.startsWith('c') || box.id?.startsWith('r'))
  return {
    id: String(box.id ?? ''),
    name: null,
    previewText,
    hasRawText: Boolean(lastMsg?.text),
    hasMessage: Boolean(lastMsg),
    contentType,
    lastMessageAt: messageTimestamp(lastMsg) || boxActivity(box),
    unreadCount: box.unreadCount ?? 0,
    isMuted: false,
    isGroup,
    isOfficial: false,
    pictureUrl: null,
    isSquare: false,
    lastSenderName: null,
  }
}

const squareSnapshotCache = new WeakMap<
  object,
  {
    revision: number
    limit: number
    at: number
    snapshots: ConversationSnapshot[]
  }
>()

async function listSquareSnapshots(
  service: LineProtocolService,
  limit: number,
): Promise<ConversationSnapshot[]> {
  const revision = Number(service.client?.revision)
  const cacheable = Number.isFinite(revision) && revision >= 0
  const now = Date.now()
  if (cacheable) {
    const cached = squareSnapshotCache.get(service)
    if (
      cached &&
      cached.revision === revision &&
      cached.limit === limit &&
      now - cached.at < revisionCacheTtlMs(service)
    ) {
      return cached.snapshots
    }
  }
  const squareChats = await service.client.getJoinedSquareChats(limit)
  const hydrated = await Promise.all(
    (squareChats || []).map(async (chat: any) => {
      let hydratedChat = chat
      if (
        !hydratedChat.lastMessage ||
        !isRenderableSquareMessage(hydratedChat.lastMessage)
      ) {
        try {
          const status = await service.client.getSquareChatStatus(chat.id)
          hydratedChat = {
            ...hydratedChat,
            lastMessage: status?.[3]?.[1] || hydratedChat.lastMessage || null,
            lastSenderName: status?.[4] || hydratedChat.lastSenderName || null,
            unreadCount: Number(status?.[5]?.[2] || hydratedChat.unreadCount),
          }
        } catch {}
        if (!isRenderableSquareMessage(hydratedChat.lastMessage)) {
          try {
            const messages = await service.client.getSquareChatMessages(
              chat.id,
              100,
            )
            hydratedChat = {
              ...hydratedChat,
              lastMessage:
                [...messages].reverse().find(isRenderableSquareMessage) ?? null,
            }
          } catch {}
        }
      }
      return hydratedChat
    }),
  )
  const snapshots = hydrated.map((chat: any): ConversationSnapshot => {
    const last = chat.lastMessage
    const timestamp = Number(last?.createdTime || last?.[6] || last?.[5] || 0)
    const content = last ? squareMessageContent(last) : null
    return {
      id: String(chat.id ?? ''),
      name: chat.name ?? null,
      previewText: content?.text ?? '',
      hasRawText: Boolean(
        last && (last.text != null || last?.[10] != null || last.createdTime),
      ),
      hasMessage: Boolean(last),
      contentType: content ? content.contentType : null,
      lastMessageAt: timestamp,
      unreadCount: Number(chat.unreadCount ?? 0),
      isMuted: Boolean(chat.isMuted),
      isGroup: true,
      isOfficial: false,
      pictureUrl: chat.pictureHash
        ? `https://obs.line-scdn.net/${chat.pictureHash}`
        : null,
      isSquare: true,
      lastSenderName: chat.lastSenderName ?? null,
    }
  })
  if (cacheable) {
    squareSnapshotCache.set(service, {
      revision,
      limit,
      at: now,
      snapshots,
    })
  }
  return snapshots
}

/**
 * Build the canonical conversation snapshots for the current session.
 *
 * @param service - Resumed LineProtocolService.
 * @param options - Limit and Square inclusion options.
 * @returns Conversation snapshots, most recently active first.
 */
export async function listConversationSnapshots(
  service: LineProtocolService,
  options: ListConversationOptions = {},
): Promise<ConversationSnapshot[]> {
  await syncConversationCheckpoint(service)
  const limit =
    typeof options.limit === 'number' && options.limit > 0
      ? options.limit
      : undefined
  const includeSquare = options.includeSquare ?? true
  // Pre-slice by box activity before per-box work: boxActivity is the latest
  // known server activity for each box, so a box outside the top N cannot end
  // up inside the final top N once Square chats are merged.
  const boxes = (
    await listBoxesByRecency(service, { withUnreadCount: true })
  ).slice(0, limit ?? Number.POSITIVE_INFINITY)
  const snapshots = await Promise.all(
    boxes.map((box: any) => buildBoxSnapshot(service, box)),
  )
  if (includeSquare) {
    try {
      const squareLimit = options.squareLimit ?? limit ?? 100
      const square = await listSquareSnapshots(service, squareLimit)
      const seen = new Set(snapshots.map((item) => item.id))
      for (const chat of square) {
        if (!chat.id || seen.has(chat.id)) continue
        snapshots.push(chat)
      }
    } catch {
      // OpenChat availability differs by LINE account/region. Talk chats
      // remain authoritative when SquareService is unavailable.
    }
  }
  snapshots.sort((a, b) => b.lastMessageAt - a.lastMessageAt)
  const selected = limit ? snapshots.slice(0, limit) : snapshots

  // Resolve names and contact-derived fields only for the final selection.
  const nonSquareIds = selected
    .filter((item) => !item.isSquare && item.id)
    .map((item) => item.id)
  const userIds = nonSquareIds.filter((id) => id.startsWith('u'))
  const contacts = await resolveContacts(service, userIds)
  const names = await resolveConversationNames(service, nonSquareIds)
  for (const item of selected) {
    if (item.isSquare) continue
    item.name = names.get(item.id) ?? null
    const chatCached = service.chatCache.get(item.id)
    const contact = contacts.get(item.id)
    let picPath: string | null = null
    if (item.isGroup && chatCached?.picturePath) {
      picPath = chatCached.picturePath
    } else if (!item.isGroup && contact?.picturePath) {
      picPath = contact.picturePath
    }
    item.pictureUrl = picPath
      ? `https://obs.line-scdn.net/${picPath.replace(/^\/+/, '')}`
      : null
    item.isMuted = item.isGroup
      ? Boolean(chatCached?.notificationDisabled)
      : Boolean(
          contact?.notificationDisabled ?? chatCached?.notificationDisabled,
        )
    item.isOfficial = Boolean(contact?.isOfficial)
  }
  return selected
}
