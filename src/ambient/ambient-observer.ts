import { parseMentionMids } from '../line/core/mention.js'
import {
  attachmentMediaType,
  stickerImageUrl,
} from '../line/core/message-content.js'
import { sanitizeMessagePreview } from '../line/core/message-preview.js'
import { LineProtocolService } from '../line/core/service.js'
import {
  type AmbientObservation,
  type AmbientObservationEvidence,
  type AmbientObservationReport,
  type AmbientObservationStatus,
  MAX_LOOKBACK_MS,
  reduceAmbientObservations,
  type WorkingEvidence,
} from './event-graph-reducer.js'
import { LineIngestionAdapter } from './ingestion-adapter.js'

export type {
  AmbientObservation,
  AmbientObservationEvidence,
  AmbientObservationReport,
  AmbientObservationStatus,
}

function mentionMids(metadata: any): string[] {
  return parseMentionMids(metadata)
}

export function normalizeSquareObservationRows(
  chat: { id: string; memberMid?: string | null },
  messages: any[],
): WorkingEvidence[] {
  const senderNames = new Map<string, string>(
    messages
      .filter((message) => message?.fromMid && message?.fromName)
      .map((message) => [String(message.fromMid), String(message.fromName)]),
  )
  return messages.map((message) => {
    const type = attachmentMediaType(Number(message.contentType ?? 0))
    const mentions = mentionMids(message.contentMetadata)
    return {
      messageId: String(message.id),
      chatId: chat.id,
      senderName: message.fromName ? String(message.fromName) : null,
      sentAt: Number(message.createdTime ?? 0),
      text: sanitizeMessagePreview(message.text) || null,
      mediaType: type,
      fileName: message.fileName ? String(message.fileName) : null,
      ocrEligible: true,
      isSelf: message.isSelf === true,
      mentionsSelf: Boolean(
        chat.memberMid && mentions.includes(String(chat.memberMid)),
      ),
      sourceUrl:
        type === 'sticker'
          ? stickerImageUrl(message.contentMetadata?.STKID)
          : null,
      mentionNames: mentions
        .map((mid) => senderNames.get(mid))
        .filter((name): name is string => Boolean(name)),
    }
  })
}

export function buildAmbientObservations(
  rows: WorkingEvidence[],
  chatNames: Map<string, string>,
  now = Date.now(),
  requestedWindowStart = now - MAX_LOOKBACK_MS,
): AmbientObservationReport {
  return reduceAmbientObservations(rows, chatNames, now, requestedWindowStart)
}

export async function scanAmbientObservations(
  requestedWindowStart?: number,
  now = Date.now(),
  activeService?: LineProtocolService,
): Promise<AmbientObservationReport> {
  const service = activeService ?? new LineProtocolService()
  if (!activeService && !(await service.resumeSession()))
    throw new Error('LINE session unavailable')

  const windowStart = Math.max(
    requestedWindowStart ?? now - MAX_LOOKBACK_MS,
    now - MAX_LOOKBACK_MS,
  )

  const adapter = new LineIngestionAdapter(service)
  const ingestion = await adapter.collectRecentEvents({ windowStart })

  const report = reduceAmbientObservations(
    ingestion.events,
    ingestion.chatNames,
    now,
    windowStart,
  )
  report.coverageLimited = ingestion.coverageLimited
  report.chatsScanned = ingestion.chatsScanned
  report.messagesScanned = ingestion.messagesScanned
  report.officialChatsSkipped = ingestion.officialChatsSkipped

  return report
}
