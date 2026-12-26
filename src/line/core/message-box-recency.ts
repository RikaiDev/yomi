import type { LineProtocolService } from './service.js'

/** Newest LINE activity time of one message, in epoch milliseconds. */
export function messageTimestamp(message: any): number {
  return Number(message?.deliveredTime || message?.createdTime || 0)
}

/** Most recent message in a list, or null when the list is empty. */
export function latestMessage(messages: any[] | undefined): any | null {
  if (!Array.isArray(messages) || messages.length === 0) return null
  return messages.reduce((latest, candidate) =>
    messageTimestamp(candidate) >= messageTimestamp(latest)
      ? candidate
      : latest,
  )
}

/** Newest activity time of one message box, in epoch milliseconds. */
export function boxActivity(box: any): number {
  const cursorTime = Number(box?.lastDeliveredMessageId?.deliveredTime || 0)
  const lastTimes = Array.isArray(box?.lastMessages)
    ? box.lastMessages.map(messageTimestamp)
    : []
  return Math.max(cursorTime, ...lastTimes, 0)
}

export interface ListBoxesOptions {
  withUnreadCount: boolean
  /** Server page size per getMessageBoxes call (default: client's 100). */
  pageSize?: number
  /** Reuse a snapshot for this long while the client revision is unchanged. */
  maxAgeMs?: number
}

/**
 * A snapshot may be reused while the LINE sync revision is unchanged: every
 * new message, read receipt, or box metadata change arrives as a sync
 * operation and advances that revision. A process with live sync polling
 * (capture owner / polling client) therefore only needs a long safety TTL; a
 * standalone process without a poll loop keeps a short TTL because it cannot
 * observe external changes until its next fetch.
 */
const LIVE_REVISION_CACHE_TTL_MS = 5 * 60 * 1000
const UNPOLLED_CACHE_TTL_MS = 5000

/** Cache lifetime for revision-keyed snapshots in this process. */
export function revisionCacheTtlMs(service: LineProtocolService): number {
  return service.captureOwner || service.client?.polling
    ? LIVE_REVISION_CACHE_TTL_MS
    : UNPOLLED_CACHE_TTL_MS
}
const boxCache = new WeakMap<
  object,
  {
    revision: number
    withUnreadCount: boolean
    pageSize: number
    at: number
    boxes: any[]
  }
>()

/**
 * Every message box, most recently active first.
 *
 * LINE returns message boxes in chat-MID order (`c…` groups, then `m…`, then
 * `u…` 1:1 chats) and one page holds only the requested count, so a single
 * `getMessageBoxes` call is neither recent nor complete: it silently drops
 * every chat whose MID sorts past the page. Page through all of them, then
 * order by activity so a caller-supplied limit keeps the newest chats.
 */
export async function listBoxesByRecency(
  service: LineProtocolService,
  options: ListBoxesOptions,
): Promise<any[]> {
  const revision = Number(service.client?.revision)
  const cacheable = Number.isFinite(revision) && revision >= 0
  const pageSize = options.pageSize ?? 100
  const maxAgeMs = options.maxAgeMs ?? revisionCacheTtlMs(service)
  const now = Date.now()
  if (cacheable) {
    const cached = boxCache.get(service)
    if (
      cached &&
      cached.revision === revision &&
      cached.withUnreadCount === options.withUnreadCount &&
      cached.pageSize === pageSize &&
      maxAgeMs > 0 &&
      now - cached.at < maxAgeMs
    ) {
      return [...cached.boxes]
    }
  }
  const result = await service.client.getAllMessageBoxes({
    lastMessagesPerMessageBoxCount: 1,
    ...(pageSize !== 100 ? { messageBoxCountLimit: pageSize } : {}),
    withUnreadCount: options.withUnreadCount,
  })
  const boxes = [...(result.messageBoxes || [])].sort(
    (a: any, b: any) => boxActivity(b) - boxActivity(a),
  )
  if (cacheable) {
    boxCache.set(service, {
      revision,
      withUnreadCount: options.withUnreadCount,
      pageSize,
      at: now,
      boxes,
    })
  }
  return boxes
}
