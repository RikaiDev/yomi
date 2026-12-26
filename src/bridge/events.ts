/**
 * Live event hub for the desktop daemon API.
 *
 * One listener set feeds every /api/v1/events subscriber from the daemon's
 * single LINE session. New messages are shaped by the same CLI message
 * formatter the desktop already decodes (cliGetChatMessagesJson), so the
 * event payload can never drift from the messages command.
 */

import { cliGetChatMessagesJson } from '../cli/query.js'
import { OP_TYPE } from '../line/core/constants.js'
import type { LineProtocolService } from '../line/core/service.js'
import { resolveChatId } from '../search/capture.js'

export interface BridgeOperationEvent {
  type: number
  chatId: string | null
  messageId: string | null
  revision: number | null
  createdTime: number | null
}

export type BridgeEvent =
  | { type: 'message'; chatId: string; message: unknown }
  | { type: 'operation'; operation: BridgeOperationEvent }
  | { type: 'session'; connected: boolean; reason: string | null }

export interface BridgeSessionState {
  connected: boolean
  reason: string | null
}

export type BridgeMessageFetcher = (
  chatId: string,
  count?: number,
  activeService?: LineProtocolService,
) => Promise<any[]>

export interface BridgeEventHub {
  /** Subscribe to live events; returns the unsubscribe function. */
  subscribe(listener: (event: BridgeEvent) => void): () => void
  /** Current session snapshot, for the initial SSE event. */
  sessionState(): BridgeSessionState
  /** Detach every LINE service listener. */
  stop(): void
}

function readSessionState(service: LineProtocolService): BridgeSessionState {
  const connected = Boolean(service?.client) && !service?.loginRequired
  return {
    connected,
    reason: connected ? null : (service?.loginReason ?? 'unavailable'),
  }
}

function operationEvent(
  op: any,
  myMid: string | null,
): BridgeOperationEvent | null {
  if (!op || typeof op !== 'object') return null
  const message = op.message
  let chatId: string | null = message ? resolveChatId(message, myMid) : null
  let messageId: string | null = message?.id ? String(message.id) : null
  if (!chatId && op.type === OP_TYPE.NOTIFIED_READ_MESSAGE) {
    chatId = op.param1 ?? null
    messageId = messageId ?? op.param2 ?? null
  } else if (!chatId && op.type === OP_TYPE.NOTIFIED_UNREAD_COUNT) {
    chatId = op.param1 ?? null
  } else if (!chatId && op.type === OP_TYPE.NOTIFIED_DESTROY_MESSAGE) {
    chatId = op.param1 ?? null
    messageId = messageId ?? op.param2 ?? null
  }
  return {
    type: Number(op.type ?? 0),
    chatId,
    messageId,
    revision: typeof op.revision === 'number' ? op.revision : null,
    createdTime: typeof op.createdTime === 'number' ? op.createdTime : null,
  }
}

/**
 * Create the live event hub for one LINE service.
 *
 * @param service - The daemon's long-lived LINE service.
 * @param options - Injectable message fetcher (tests) and service override.
 */
export function createBridgeEventHub(
  service: LineProtocolService,
  options: { fetchMessages?: BridgeMessageFetcher } = {},
): BridgeEventHub {
  const fetchMessages = options.fetchMessages ?? cliGetChatMessagesJson
  const listeners = new Set<(event: BridgeEvent) => void>()
  let state = readSessionState(service)
  let attachedClient: any = null
  let stopped = false

  const emit = (event: BridgeEvent) => {
    for (const listener of [...listeners]) {
      try {
        listener(event)
      } catch {}
    }
  }

  const emitOperation = (op: any) => {
    const operation = operationEvent(op, service.profile?.mid ?? null)
    if (operation) emit({ type: 'operation', operation })
  }

  const onMessage = (message: any) => {
    const chatId = resolveChatId(message, service.profile?.mid ?? null)
    if (!chatId) return
    const fallback = () =>
      emit({
        type: 'operation',
        operation: {
          type: OP_TYPE.RECEIVE_MESSAGE,
          chatId,
          messageId: message?.id ? String(message.id) : null,
          revision: null,
          createdTime:
            typeof message?.createdTime === 'number'
              ? message.createdTime
              : null,
        },
      })
    void (async () => {
      try {
        const items = await fetchMessages(chatId, 5, service)
        const shaped = items?.find(
          (item: any) => String(item?.id) === String(message?.id),
        )
        if (shaped) {
          emit({ type: 'message', chatId, message: shaped })
        } else {
          fallback()
        }
      } catch {
        fallback()
      }
    })()
  }

  const onOperation = (op: any) => {
    // RECEIVE_MESSAGE is emitted as a shaped message event instead; every
    // other operation (read receipts, unsends, profile changes) is a hint
    // for the desktop to refresh.
    if (op?.type === OP_TYPE.RECEIVE_MESSAGE) return
    emitOperation(op)
  }

  const detachClient = () => {
    const client = attachedClient
    attachedClient = null
    if (!client?.removeListener) return
    client.removeListener('message', onMessage)
    client.removeListener('operation', onOperation)
  }

  const attachClient = () => {
    const client = service.client
    if (!client || client === attachedClient) return
    detachClient()
    attachedClient = client
    client.on('message', onMessage)
    client.on('operation', onOperation)
  }

  const updateSession = () => {
    attachClient()
    const next = readSessionState(service)
    if (next.connected === state.connected && next.reason === state.reason) {
      return
    }
    state = next
    emit({ type: 'session', connected: next.connected, reason: next.reason })
  }

  const onLoginRequired = (payload: any) => {
    const reason =
      service.loginReason ??
      (typeof payload?.reason === 'string' ? payload.reason : null) ??
      'expired'
    state = { connected: false, reason }
    emit({ type: 'session', connected: false, reason })
  }

  service.on('state', updateSession)
  service.on('line:loginRequired', onLoginRequired)
  attachClient()

  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    sessionState() {
      state = readSessionState(service)
      return state
    },
    stop() {
      if (stopped) return
      stopped = true
      service.off('state', updateSession)
      service.off('line:loginRequired', onLoginRequired)
      detachClient()
      listeners.clear()
    },
  }
}
