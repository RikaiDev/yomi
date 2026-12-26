/**
 * Yomi cross-conversation message collector.
 *
 * LINE only exposes per-conversation reads; there is no "search all my
 * chats" primitive server-side. This module is the explicit, caller-
 * invoked bulk fetch that pulls recent messages from one or more LINE
 * conversations and upserts them into the local FTS5 search index (see
 * ./store.ts) so search_messages has something to query.
 *
 * This is the ONLY place in Yomi allowed to bulk-fetch across chats, and
 * only because it is explicit: it runs exactly once per collect_messages
 * tool call, never on a timer, never in the background. The pure-query MCP
 * tools (list_conversations, get_chat_messages, ...) never call this and
 * remain unaffected.
 *
 * Reuses the existing read+decrypt path (LineProtocolService.
 * getRecentMessages, which already runs messages through E2EE decrypt) —
 * message fetching and decryption are not reimplemented here.
 *
 * Collection stores text only. Vectors have one owner, the background worker
 * (./embedding-worker.ts), which embeds exactly the messages that lack one.
 * Embedding here as well would repeat finished work on every run.
 */

import { listBoxesByRecency } from '../line/core/message-box-recency.js'
import {
  resolveConversationNames,
  resolveSenderNames,
} from '../line/core/names.js'
import type { LineProtocolService } from '../line/core/service.js'
import { createCliLogger } from '../util/log.js'
import type { Embedder } from './embedder.js'
import { getExcludedChatIds } from './scope.js'
import type { Database } from './sqlite.js'
import {
  getMessagesMissingEmbedding,
  type MessageRecord,
  upsertEmbeddings,
  upsertMessages,
} from './store.js'

const log = createCliLogger('Yomi')

const DEFAULT_EMBED_BATCH = 8
const MAX_EMBED_TEXT_CHARS = 2000

function embedBatchSize(): number {
  const raw = Number(process.env.YOMI_EMBED_BATCH)
  if (Number.isFinite(raw) && raw >= 1) return Math.min(Math.floor(raw), 64)
  return DEFAULT_EMBED_BATCH
}

function normalizeEmbedText(text: string): string {
  const t = text ?? ''
  return t.length > MAX_EMBED_TEXT_CHARS ? t.slice(0, MAX_EMBED_TEXT_CHARS) : t
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/** Options for one collect_messages run. */
export interface CollectMessagesOptions {
  /** Chat MIDs to collect from. Omit to collect from all conversations. */
  chatIds?: string[]
  /** Maximum recent messages to fetch per chat (default 100). */
  perChat?: number
  /**
   * Wall-clock budget for the chat loop, in milliseconds. When the budget is
   * exhausted the run stops early and returns what it indexed so far — the
   * next run resumes from the chats that were not reached, so a bounded run
   * degrades in latency, never in coverage.
   */
  budgetMs?: number
}

/** Summary of one collect_messages run. */
export interface CollectMessagesSummary {
  chatsScanned: number
  messagesIndexed: number
}

const DEFAULT_PER_CHAT = 100
const DEFAULT_CHAT_LIMIT = 200

/**
 * Resolve the target chat ids for a collection run, along with a
 * best-effort display name for each.
 *
 * @param service - Resumed LineProtocolService.
 * @param chatIds - Caller-supplied chat ids; when omitted, all conversations are used.
 * @returns Map of chat MID to resolved name (null when unresolvable).
 */
async function resolveTargetChats(
  service: LineProtocolService,
  chatIds: string[] | undefined,
): Promise<Map<string, string | null>> {
  if (chatIds && chatIds.length > 0) {
    return resolveConversationNames(service, chatIds)
  }
  const boxes = (
    await listBoxesByRecency(service, { withUnreadCount: false })
  ).slice(0, DEFAULT_CHAT_LIMIT)
  const ids = boxes.map((box: any) => box.id).filter(Boolean)
  return resolveConversationNames(service, ids)
}

/**
 * Collect recent messages from one or more LINE conversations and upsert
 * them into the local search index. Explicit operation — runs only when a
 * caller invokes the `collect_messages` MCP tool.
 *
 * Messages without decrypted/plaintext text (media-only, or E2EE-locked)
 * are skipped rather than indexed as empty rows — nothing fabricated.
 * Chats on the exclusion denylist (see ../search/scope.ts) are dropped
 * before the fetch loop, so they are never fetched from LINE or indexed.
 *
 * @param service - Resumed LineProtocolService.
 * @param options - Collection options.
 * @returns Summary of chats scanned and messages indexed.
 */
export async function collectMessages(
  service: LineProtocolService,
  options: CollectMessagesOptions = {},
): Promise<CollectMessagesSummary> {
  const perChat = options.perChat ?? DEFAULT_PER_CHAT
  const chatNames = await resolveTargetChats(service, options.chatIds)
  // Scoping is a denylist: excluded chats are removed here, before the
  // fetch loop below, so they are never fetched from LINE or indexed —
  // not just filtered out of the results afterward. See ../search/scope.ts.
  const excluded = getExcludedChatIds()
  for (const chatId of excluded) {
    chatNames.delete(chatId)
  }
  let messagesIndexed = 0
  const startedAt = Date.now()
  const deadline =
    typeof options.budgetMs === 'number' && options.budgetMs > 0
      ? startedAt + options.budgetMs
      : null

  for (const [chatId, chatName] of chatNames) {
    if (deadline && Date.now() >= deadline) {
      log.warn('collect.budget_exhausted', {
        elapsedMs: Date.now() - startedAt,
        chatsScanned: messagesIndexed,
      })
      break
    }
    const messages = await service.getRecentMessages(chatId, perChat)
    const withText = messages.filter(
      (message: any) =>
        (typeof message.text === 'string' && message.text.length > 0) ||
        message.contentType === 7,
    )
    if (withText.length === 0) {
      await yieldToEventLoop()
      continue
    }
    const senderNames = await resolveSenderNames(
      service,
      withText.map((message: any) => message.from).filter(Boolean),
    )
    const rows: MessageRecord[] = withText.map((message: any) => {
      const isSticker = message.contentType === 7
      const meta = message?.contentMetadata || {}
      const stickerId = isSticker && meta.STKID ? String(meta.STKID) : null
      const stickerPackageId =
        isSticker && meta.STKPKGID ? String(meta.STKPKGID) : null
      const stickerText = meta.STKTXT ? String(meta.STKTXT) : ''
      return {
        chatId,
        chatName: chatName ?? null,
        messageId: String(message.id),
        fromMid: message.from ?? null,
        fromName: senderNames.get(message.from) ?? null,
        text: isSticker
          ? stickerText || `[sticker:${stickerPackageId}/${stickerId}]`
          : message.text,
        createdTime: message.createdTime ?? message.deliveredTime ?? null,
        contentType: message.contentType ?? 0,
        stickerId,
        stickerPackageId,
      }
    })
    messagesIndexed += upsertMessages(rows)
    await yieldToEventLoop()
  }

  return { chatsScanned: chatNames.size, messagesIndexed }
}

/**
 * Embed a bounded batch of indexed messages that still lack a vector for the
 * given model, in batches, from stored text alone (no LINE round-trip).
 *
 * If the model fails mid-batch it logs the failure and rethrows so the
 * background worker's backoff applies to a broken embedder; vectors stored
 * before the failure stay saved. Idempotent — a fully-embedded index makes
 * this a no-op.
 *
 * This is the unit of work the background embedding worker calls on every
 * idle tick: a small, bounded batch instead of the whole backlog, so the
 * worker can be interrupted at any point without losing or repeating work.
 *
 * @param embedder - Injected embedder to embed missing rows with.
 * @param max - Maximum number of messages to embed in this call.
 * @param handle - Database handle to read and write. Defaults to the shared
 *   index; tests pass their own so they never touch the real one.
 * @returns Number of messages newly embedded and stored.
 */
export async function embedMissingBatch(
  embedder: Embedder,
  max: number,
  handle?: Database,
): Promise<number> {
  const limit = Math.max(0, max)
  if (limit === 0) {
    return 0
  }
  const missing = getMessagesMissingEmbedding(
    embedder.modelLabel,
    limit,
    handle,
  )
  if (missing.length === 0) {
    return 0
  }
  let embedded = 0
  const batchSize = embedBatchSize()
  for (let i = 0; i < missing.length; i += batchSize) {
    const batch = missing.slice(i, i + batchSize)
    try {
      const vectors = await embedder.embed(
        batch.map((row) => normalizeEmbedText(row.text)),
      )
      embedded += upsertEmbeddings(
        batch.map((row, j) => ({
          messageId: row.messageId,
          vector: vectors[j],
        })),
        embedder.modelLabel,
        handle,
      )
    } catch (error: any) {
      log.warn('embed.batch_failed', {
        error: error?.message ?? String(error),
        remaining: missing.length - embedded,
      })
      // Swallowing here made the worker treat a dead embedder as a
      // successful no-op tick: it reset the backoff and retried every
      // interval forever. Rethrow so the worker backs off (and logs
      // worker_failed), while rows embedded before the failure stay saved.
      throw error
    }
    if (i + batchSize < missing.length) {
      await yieldToEventLoop()
    }
  }
  return embedded
}
