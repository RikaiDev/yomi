/**
 * Shared presentation of one LINE message: previews, placeholders, rich/Flex
 * fields, call-history tokens, media descriptors, Square helpers, and the
 * human-readable time label.
 *
 * Every conversation/message surface (MCP handlers, desktop JSON bridge, CLI)
 * reads these facts from here instead of keeping its own copy: two copies
 * drifted before (one surface leaked raw placeholders, another dropped rich
 * metadata), so this module is the single owner.
 */

import { interpretChatEvent } from './chat-event.js'
import { CONTENT_TYPE_LABELS } from './constants.js'
import {
  type FlexMessageDocument,
  interpretFlexMessage,
  processFlexMessage,
} from './flex-message.js'
import { messageTimestamp } from './message-box-recency.js'
import { sanitizeMessagePreview } from './message-preview.js'

export function parseMediaText(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string' || !value.trim()) return {}
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

/** Only expose web URLs from LINE rich-message metadata. */
export function safeWebUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null
  try {
    const url = new URL(value.trim())
    return url.protocol === 'https:' || url.protocol === 'http:'
      ? url.toString()
      : null
  } catch {
    return null
  }
}

export function firstWebLink(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = firstWebLink(item)
      if (found) return found
    }
    return null
  }
  const record = value as Record<string, unknown>
  for (const [key, item] of Object.entries(record)) {
    if (key === 'linkUri') {
      const found = safeWebUrl(item)
      if (found) return found
    }
    const nested = firstWebLink(item)
    if (nested) return nested
  }
  return null
}

export function richFields(message: any): {
  altText: string
  mediaUrl: string | null
  actionUrl: string | null
  flexDocument: FlexMessageDocument | null
} {
  const metadata =
    message?.contentMetadata && typeof message.contentMetadata === 'object'
      ? (message.contentMetadata as Record<string, unknown>)
      : {}
  const interpreted = interpretFlexMessage(message)
  const flexDocument = processFlexMessage(message)
  const explicitAlt = sanitizeMessagePreview(metadata.ALT_TEXT) || ''
  const altText = interpreted.summary || explicitAlt
  const mediaUrl = safeWebUrl(metadata.DOWNLOAD_URL) || interpreted.imageUrl
  const redirect = safeWebUrl(metadata.LINE_TAG_REDIRECTOR)
  let markup: unknown = metadata.MARKUP_JSON
  if (typeof markup === 'string') {
    try {
      markup = JSON.parse(markup)
    } catch {
      markup = null
    }
  }
  return {
    altText,
    mediaUrl,
    actionUrl: redirect || interpreted.actionUrl || firstWebLink(markup),
    flexDocument,
  }
}

export function messagePlaceholder(
  contentType: number,
  hasOpaquePayload = false,
): string {
  switch (contentType) {
    case 0:
      return hasOpaquePayload ? '[yomi:encrypted]' : '[yomi:message]'
    case 7:
      return '[yomi:sticker]'
    case 4:
      return '[yomi:web]'
    case 5:
      return '[yomi:pdf]'
    case 6:
      return '[yomi:call]'
    case 8:
      return '[yomi:status]'
    case 9:
      return '[yomi:gift]'
    case 10:
      return '[yomi:note]'
    case 11:
      return '[yomi:app]'
    case 12:
      return '[yomi:share]'
    case 13:
      return '[yomi:contact]'
    case 15:
      return '[yomi:location]'
    case 16:
      return '[yomi:post]'
    case 17:
      return '[yomi:rich]'
    case 18:
      return '[yomi:chat_event]'
    case 19:
      return '[yomi:music]'
    case 20:
      return '[yomi:payment]'
    case 21:
      return '[yomi:extended_image]'
    case 22:
      return '[yomi:rich]'
    case 1:
      return '[yomi:image]'
    case 2:
      return '[yomi:video]'
    case 3:
      return '[yomi:audio]'
    case 14:
      return '[yomi:file]'
    default:
      return hasOpaquePayload
        ? '[yomi:encrypted]'
        : `[yomi:line_content:${contentType}]`
  }
}

/**
 * Whether the sender retracted the message. LINE keeps the record and strips the
 * encrypted body, so whatever media it still addresses cannot be read.
 */
export function isUnsent(message: any): boolean {
  return message?.contentMetadata?.UNSENT === 'true'
}

export function messageFallback(message: any): string {
  if (isUnsent(message)) return '[yomi:unsent]'
  const altText = messageAltText(message?.contentMetadata)
  if (altText) return altText
  return message?.e2eeDecryptFailure
    ? '[yomi:decrypt_failed]'
    : messagePlaceholder(
        Number(message?.contentType || 0),
        Boolean(message?.text),
      )
}

/** Convert LINE's private CALL transport string into a stable UI token. */
export function callHistoryPreview(value: unknown, isSelf: boolean): string {
  if (typeof value !== 'string') return '[yomi:call]'
  const match =
    /^Call History\s*:\s*(\d+)\s+millisecs,\s*Result:\s*(\d+)$/i.exec(
      value.trim(),
    )
  if (!match) return '[yomi:call]'
  const milliseconds = Number(match[1])
  const result = Number(match[2])
  if (result === 16 && milliseconds > 0) {
    return `[yomi:call_duration:${Math.floor(milliseconds / 1000)}]`
  }
  if (result === 77) {
    return isSelf ? '[yomi:call_no_answer]' : '[yomi:call_missed]'
  }
  return '[yomi:call]'
}

export function messageAltText(metadata: any): string {
  for (const key of ['ALT_TEXT', 'altText', 'ALT']) {
    const value = sanitizeMessagePreview(metadata?.[key])
    if (value) return value
  }
  return ''
}

export function parseEmojiRanges(
  metadata: Record<string, unknown>,
): Array<{ location: number; length: number; url: string }> {
  if (typeof metadata.REPLACE !== 'string') return []
  try {
    const parsed = JSON.parse(metadata.REPLACE) as {
      sticon?: {
        resources?: Array<{
          S?: number
          E?: number
          productId?: string
          sticonId?: string
        }>
      }
    }
    return (parsed.sticon?.resources || []).flatMap((resource) => {
      const location = Number(resource.S)
      const end = Number(resource.E)
      if (
        !Number.isInteger(location) ||
        !Number.isInteger(end) ||
        end <= location ||
        !resource.productId ||
        !resource.sticonId
      )
        return []
      return [
        {
          location,
          length: end - location,
          url: `https://stickershop.line-scdn.net/sticonshop/v1/sticon/${resource.productId}/android/${resource.sticonId}.png`,
        },
      ]
    })
  } catch {
    return []
  }
}

export function isRichContentType(contentType: number): boolean {
  return contentType === 17 || contentType === 22
}

export function formatTimestamp(timestamp: number): string {
  if (!timestamp || timestamp <= 0) return ''
  const date = new Date(Number(timestamp))
  const now = new Date()

  const isToday =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()

  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  const isYesterday =
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate()

  const hours = date.getHours().toString().padStart(2, '0')
  const minutes = date.getMinutes().toString().padStart(2, '0')

  if (isToday) {
    return `${hours}:${minutes}`
  }
  if (isYesterday) {
    return '昨天'
  }
  if (date.getFullYear() === now.getFullYear()) {
    return `${date.getMonth() + 1}月${date.getDate()}日`
  }
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`
}

export function squareMessageContent(message: any): {
  contentType: number
  metadata: any
  text: string | null
} {
  const contentType = Number(message?.contentType ?? message?.[15] ?? 0)
  const metadata = message?.contentMetadata ?? message?.[18]
  const text =
    messageAltText(metadata) ||
    sanitizeMessagePreview(message?.text ?? message?.[10]) ||
    null
  return { contentType, metadata, text }
}

export function isRenderableSquareMessage(message: any): boolean {
  const content = squareMessageContent(message)
  return content.contentType !== 0 || content.text !== null
}

/** Normalize provider-specific message windows to the newest chronological page. */
export function newestMessageWindow(messages: any[], count: number): any[] {
  return [...messages]
    .sort((a, b) => messageTimestamp(a) - messageTimestamp(b))
    .slice(-Math.max(0, count))
}

const ATTACHMENT_MEDIA_TYPES: Record<number, string> = {
  1: 'image',
  2: 'video',
  3: 'audio',
  7: 'sticker',
  14: 'file',
}

/** Downloadable/attachment media kind per LINE content type, or null. */
export function attachmentMediaType(contentType: number): string | null {
  return ATTACHMENT_MEDIA_TYPES[contentType] ?? null
}

/** Short media-kind label per LINE content type, for UI payloads. */
export function messageMediaType(contentType: number): string | null {
  if (contentType === 6) return 'call'
  if (contentType === 17 || contentType === 22) return 'rich'
  return attachmentMediaType(contentType)
}

/** Label for one LINE content type (`unknown_<n>` when not enumerated). */
export function contentTypeLabel(contentType: number): string {
  return CONTENT_TYPE_LABELS[contentType] ?? `unknown_${contentType}`
}

/** Sticker id/package pair carried by a LINE sticker message. */
export function messageStickerInfo(message: any): {
  stickerId: string | null
  packageId: string | null
} {
  const meta = message?.contentMetadata || {}
  if (meta.STKID && meta.STKPKGID) {
    return { stickerId: String(meta.STKID), packageId: String(meta.STKPKGID) }
  }
  return { stickerId: null, packageId: null }
}

/** Public CDN URL of one LINE sticker image. */
export function stickerImageUrl(stickerId: unknown): string | null {
  if (!stickerId) return null
  return `https://stickershop.line-scdn.net/stickershop/v1/sticker/${stickerId}/android/sticker.png`
}

/** Best-known original filename for one message. */
export function messageFileName(message: any): string | null {
  const metadata = message?.contentMetadata || {}
  const mediaText = parseMediaText(message?.text)
  return (
    (typeof mediaText.fileName === 'string' ? mediaText.fileName : null) ||
    (typeof metadata.FILE_NAME === 'string' ? metadata.FILE_NAME : null) ||
    (typeof metadata.FILE_NAME_ORIGINAL === 'string'
      ? metadata.FILE_NAME_ORIGINAL
      : null) ||
    (typeof metadata.name === 'string' ? metadata.name : null)
  )
}

/**
 * Display text for one decrypted/plain message, using the shared placeholders
 * and rich/call/chat-event interpretations. Callers that add a provider- or
 * contract-specific fallback should only do so after this returns empty.
 */
export function messageDisplayText(
  message: any,
  options: { isSelf: boolean; names?: Map<string, string> },
): string {
  const contentType = Number(message?.contentType || 0)
  const rich = isRichContentType(contentType) ? richFields(message) : null
  let text = sanitizeMessagePreview(message?.text)
  if (contentType === 6)
    text = callHistoryPreview(message?.text, options.isSelf)
  if (contentType === 18)
    text = interpretChatEvent(message, options.names ?? new Map())
  if (rich?.altText) text = rich.altText
  if (!text) text = messageFallback(message)
  return text
}
