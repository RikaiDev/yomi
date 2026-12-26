import { MESSAGE_RELATION_REPLY } from '../../line/client/parsers.js'
import { isSquareChatMid } from '../../line/client/square-service/client.js'
import { listConversationSnapshots } from '../../line/core/conversation-query.js'
import { parseMentionEntries } from '../../line/core/mention.js'
import { listBoxesByRecency } from '../../line/core/message-box-recency.js'
import {
  contentTypeLabel as describeContentType,
  isUnsent,
  messageStickerInfo,
} from '../../line/core/message-content.js'
import { sanitizeMessagePreview } from '../../line/core/message-preview.js'
import {
  resolveConversationNames,
  resolveSenderNames,
} from '../../line/core/names.js'
import type { LineProtocolService } from '../../line/core/service.js'
import { getExcludedChatIds } from '../../search/scope.js'
import { createCliLogger } from '../../util/log.js'
import { resolveLineMediaDescriptor, resolveLineMediaType } from '../media.js'
import { createPhiAccumulator, maskInto, phiNote } from '../phi-guard.js'
import { jsonResult, toolError, toonText } from './shared.js'

const log = createCliLogger('Yomi')

/** What a reader is told a message holds. A retracted one holds nothing to open. */
function messageBody(message: any, contentType: number) {
  if (isUnsent(message)) return { mediaType: null, text: '[已收回訊息]' }
  const hasMedia = resolveLineMediaDescriptor(message) !== null
  return {
    mediaType: hasMedia ? resolveLineMediaType(contentType) : null,
    text:
      sanitizeMessagePreview(message.text) ||
      (message.text ? '[加密訊息]' : null),
  }
}

function classifySourceType(
  _chatId: string,
  senderMid: string | null,
  senderName: string | null,
  isSelf: boolean,
): 'user' | 'official' | 'bot' | 'system' {
  if (isSelf) return 'user'
  if (!senderMid) return 'system'
  if (senderMid.startsWith('u') && senderName?.includes('官方'))
    return 'official'
  if (senderMid.startsWith('u') && senderName?.includes('Bot')) return 'bot'
  return 'user'
}

export function extractReplyTo(message: any): string | null {
  if (
    message?.messageRelationType === MESSAGE_RELATION_REPLY &&
    message.relatedMessageId
  ) {
    return message.relatedMessageId
  }
  const meta = message?.contentMetadata || {}
  // RELATED_MESSAGE_ID or similar fields for replies
  return meta.RELATED_MESSAGE_ID ? String(meta.RELATED_MESSAGE_ID) : null
}

function extractMentions(
  message: any,
): Array<{ mid: string; start: number; end: number; name?: string }> | null {
  const entries = parseMentionEntries(message?.contentMetadata)
  if (entries === null) return null
  return entries
    .filter((entry) => entry.mid !== null)
    .map((entry) => ({
      mid: entry.mid as string,
      start: entry.start,
      end: entry.end,
      ...(entry.name !== null ? { name: entry.name } : {}),
    }))
}

/**
 * Handle `list_conversations` — list LINE conversations (chats, groups, rooms)
 * with unread counts, a last-message preview, and a resolved display name.
 *
 * @param service - Resumed LineProtocolService.
 * @param args - Tool arguments.
 * @returns MCP tool result.
 */
export async function handleListConversations(
  service: LineProtocolService,
  args: { limit?: number },
) {
  const limit = args.limit ?? 20
  const snapshots = await listConversationSnapshots(service, {
    limit,
    includeSquare: true,
    squareLimit: limit,
  })
  const acc = createPhiAccumulator()
  const conversations = snapshots.map((snapshot) => {
    const preview = snapshot.isSquare
      ? maskInto(
          acc,
          snapshot.previewText || (snapshot.hasMessage ? '[社群訊息]' : null),
        )
      : maskInto(
          acc,
          snapshot.previewText || (snapshot.hasRawText ? '[加密訊息]' : null),
        )
    return {
      id: snapshot.id,
      lastMessagePreview: preview,
      name: maskInto(acc, snapshot.name),
      unreadCount: snapshot.unreadCount,
      lastMessageTime: snapshot.lastMessageAt,
      ...(snapshot.isSquare && snapshot.lastSenderName
        ? { lastSenderName: maskInto(acc, snapshot.lastSenderName) }
        : {}),
    }
  })
  const content: any[] = [
    { type: 'text' as const, text: toonText(conversations) },
  ]
  const note = phiNote(acc)
  if (note) content.push(note)
  return { content }
}

/**
 * Handle `get_chat_messages` — fetch messages from one conversation,
 * E2EE-decrypted when key material is available, each with a resolved sender
 * name; pages older history with `before`.
 *
 * Without `before`, returns the most recent `count` messages (unchanged
 * behavior). With `before`, fetches exactly one page of messages older
 * than that cursor via getPreviousMessagesV2WithRequest — no pagination
 * loop, no bulk backfill.
 *
 * `mentions` is a deliberately read-only probe: LINE mentions are not in
 * `text` (a plain `@name` there is just text, not a real mention — the
 * actual mention data lives in `contentMetadata.MENTION`, already parsed
 * per-message by parsers.ts). Nobody has verified MENTION's shape against
 * a real payload, so it is passed through raw and unparsed rather than
 * guessed at. This is the spec-gathering step; do not "finish" mentions by
 * inventing a parsed shape or an outbound (send-a-mention) implementation
 * from this alone — wait for an operator to observe the real payload
 * against a live mentioning message first.
 *
 * @param service - Resumed LineProtocolService.
 * @param args - Tool arguments.
 * @returns MCP tool result.
 */
export async function handleGetChatMessages(
  service: LineProtocolService,
  args: {
    chatId: string
    count?: number
    before?: { messageId?: string; deliveredTime?: number }
  },
) {
  if (!args.chatId) {
    return toolError('chat_id is required.')
  }
  if (isSquareChatMid(args.chatId)) {
    const squareMessages = await service.client.getSquareChatMessages(
      args.chatId,
      args.count ?? 50,
    )
    const acc = createPhiAccumulator()
    const shaped = squareMessages.map((message: any) => {
      const contentTypeNum = Number(message.contentType)
      const contentTypeLabel = describeContentType(contentTypeNum)
      const stickerInfo = messageStickerInfo(message)
      const replyTo = extractReplyTo(message)
      const mentions = extractMentions(message)
      return {
        createdTime: message.createdTime,
        deliveredTime: message.createdTime,
        from: message.fromMid,
        fromName: maskInto(acc, message.fromName),
        id: message.id,
        contentType: contentTypeNum,
        contentTypeLabel,
        mediaType: resolveLineMediaType(contentTypeNum),
        mentions,
        text: maskInto(
          acc,
          sanitizeMessagePreview(message.text) || '[社群訊息]',
        ),
        e2eeDecrypted: null,
        isSelf: false,
        sourceType: 'user',
        stickerId: stickerInfo.stickerId,
        packageId: stickerInfo.packageId,
        replyToMessageId: replyTo,
        service: 'SQUARE',
      }
    })
    const content: any[] = [{ type: 'text' as const, text: toonText(shaped) }]
    const note = phiNote(acc)
    if (note) content.push(note)
    return { content }
  }
  const fetched = args.before
    ? await service.getPreviousMessages(
        args.chatId,
        args.count ?? 50,
        args.before,
      )
    : await service.getRecentMessages(args.chatId, args.count ?? 50)
  // LINE's getPreviousMessagesV2 treats endMessageId as INCLUSIVE, so the
  // cursor message reappears at the top of each older page. Drop it so
  // `before` returns strictly-older messages and callers can page without
  // dedup.
  const messages = args.before?.messageId
    ? fetched.filter(
        (message: any) => String(message.id) !== String(args.before?.messageId),
      )
    : fetched
  const names = await resolveSenderNames(
    service,
    messages.map((message: any) => message.from).filter(Boolean),
  )
  const myMid = service.profile?.mid
  const acc = createPhiAccumulator()
  const readReceipts = service.client?._readReceipts ?? new Map()
  const receipt = readReceipts.get(args.chatId)
  const shaped = messages.map((message: any) => {
    const contentTypeNum = Number(message.contentType ?? 0)
    const contentTypeLabel = describeContentType(contentTypeNum)
    const isSelf = message.from === myMid
    const senderName = names.get(message.from) ?? null
    const sourceType = classifySourceType(
      args.chatId,
      message.from,
      senderName,
      isSelf,
    )
    const stickerInfo = messageStickerInfo(message)
    const replyTo = extractReplyTo(message)
    const mentions = extractMentions(message)
    const body = messageBody(message, contentTypeNum)
    let readTime: number | undefined
    if (isSelf && receipt?.lastReadMessageId) {
      try {
        const msgId =
          typeof message.id === 'bigint' ? message.id : BigInt(message.id)
        const lastReadId =
          typeof receipt.lastReadMessageId === 'bigint'
            ? receipt.lastReadMessageId
            : BigInt(receipt.lastReadMessageId)
        if (msgId <= lastReadId) {
          readTime = receipt.readTime
        }
      } catch {}
    }
    return {
      createdTime: message.createdTime,
      deliveredTime: message.deliveredTime,
      from: message.from,
      fromName: maskInto(acc, senderName),
      id: message.id,
      contentType: contentTypeNum,
      contentTypeLabel,
      mediaType: body.mediaType,
      mentions,
      text: maskInto(acc, body.text),
      e2eeDecrypted: message.e2eeDecrypted ?? null,
      isSelf,
      sourceType,
      stickerId: stickerInfo.stickerId,
      packageId: stickerInfo.packageId,
      replyToMessageId: replyTo,
      readTime,
      // Emitted ONLY when the message decrypted but could not be authenticated
      // (LINE E2EE v1 — AES-CBC, no tag, no AAD), so its presence is a signal
      // rather than noise on the ~98% of traffic that is v2 and verified.
      ...(message.e2eeDecrypted && message.e2eeIntegrityVerified === false
        ? { e2eeIntegrityVerified: false }
        : {}),
    }
  })
  const content: any[] = [{ type: 'text' as const, text: toonText(shaped) }]
  const note = phiNote(acc)
  if (note) content.push(note)
  return { content }
}

/**
 * Handle `mark_read` — explicitly send a LINE read receipt (sendChatChecked)
 * for one conversation. This is the user-intent path; background capture and
 * get_unread_digest never mark read. When messageId is omitted, marks read up
 * to the latest message. Honest failure if nothing can be marked.
 *
 * @param service - Resumed LineProtocolService.
 * @param args - Tool arguments.
 * @returns MCP tool result.
 */
export async function handleMarkRead(
  service: LineProtocolService,
  args: { chatId: string; messageId?: string },
) {
  if (!args.chatId) {
    return toolError('chat_id is required.')
  }
  const result = await service.markChatRead(args.chatId, args.messageId)
  log.info('mark_read.done', { chatId: args.chatId, marked: result.marked })
  return jsonResult(result)
}

/**
 * Handle `get_unread_digest` — one-shot composite: every conversation with
 * unread messages, each with its most recent messages, so a caller can
 * summarize/triage in a single call instead of list_conversations + N
 * get_chat_messages. Purely read-only: it never marks anything read and never
 * touches the local search index. Denylist-excluded chats are omitted. No
 * unread → empty list (honest, not fabricated).
 *
 * @param service - Resumed LineProtocolService.
 * @param args - Tool arguments.
 * @returns MCP tool result.
 */
export async function handleGetUnreadDigest(
  service: LineProtocolService,
  args: { perChat?: number; limit?: number },
) {
  const excluded = getExcludedChatIds()
  const allUnread = (
    await listBoxesByRecency(service, { withUnreadCount: true })
  ).filter(
    (box: any) => (box.unreadCount ?? 0) > 0 && box.id && !excluded.has(box.id),
  )
  const unreadBoxes =
    args.limit && args.limit > 0 ? allUnread.slice(0, args.limit) : allUnread
  const names = await resolveConversationNames(
    service,
    unreadBoxes.map((box: any) => box.id),
  )
  const perChat = args.perChat ?? 10
  const myMid = service.profile?.mid
  const acc = createPhiAccumulator()
  const digest = await Promise.all(
    unreadBoxes.map(async (box: any) => {
      const messages = await service.getRecentMessages(box.id, perChat)
      const senderNames = await resolveSenderNames(
        service,
        messages.map((m: any) => m.from).filter(Boolean),
      )
      return {
        chatId: box.id,
        name: names.get(box.id) ?? null,
        unreadCount: box.unreadCount ?? 0,
        messages: messages.map((m: any) => {
          const contentTypeNum = Number(m.contentType ?? 0)
          const contentTypeLabel = describeContentType(contentTypeNum)
          const isSelf = m.from === myMid
          const senderName = senderNames.get(m.from) ?? null
          const sourceType = classifySourceType(
            box.id,
            m.from,
            senderName,
            isSelf,
          )
          const stickerInfo = messageStickerInfo(m)
          const replyTo = extractReplyTo(m)
          const mentions = extractMentions(m)
          const body = messageBody(m, contentTypeNum)
          return {
            createdTime: m.createdTime,
            deliveredTime: m.deliveredTime,
            from: m.from,
            fromName: maskInto(acc, senderName),
            id: m.id,
            contentType: contentTypeNum,
            contentTypeLabel,
            mediaType: body.mediaType,
            mentions,
            text: maskInto(acc, body.text),
            e2eeDecrypted: m.e2eeDecrypted ?? null,
            isSelf,
            sourceType,
            stickerId: stickerInfo.stickerId,
            packageId: stickerInfo.packageId,
            replyToMessageId: replyTo,
          }
        }),
      }
    }),
  )
  const content: any[] = [{ type: 'text' as const, text: toonText(digest) }]
  if (unreadBoxes.length < allUnread.length) {
    content.push({
      type: 'text' as const,
      text: `Showing the ${unreadBoxes.length} most recently active of ${allUnread.length} unread conversations (limit=${args.limit}). Omit limit to list all.`,
    })
  }
  const note = phiNote(acc)
  if (note) content.push(note)
  return { content }
}
