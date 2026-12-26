import { describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { type BridgeEvent, createBridgeEventHub } from './events.js'

function makeService() {
  const client = new EventEmitter() as any
  const service = new EventEmitter() as any
  service.client = client
  service.profile = { mid: 'u_self' }
  service.loginRequired = false
  service.loginReason = null
  return { service, client }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('bridge event hub', () => {
  test('shapes new messages with the message fetcher and maps operations', async () => {
    const { service, client } = makeService()
    const seen: BridgeEvent[] = []
    const requested: string[] = []
    const hub = createBridgeEventHub(service, {
      fetchMessages: async (chatId, count) => {
        requested.push(`${chatId}:${count}`)
        return [{ id: 'm1', chatId, text: 'hi' }]
      },
    })
    hub.subscribe((event) => seen.push(event))

    client.emit('message', {
      id: 'm1',
      from: 'u_peer',
      to: 'u_self',
      toType: 0,
      createdTime: 1000,
    })
    await flush()
    expect(requested).toEqual(['u_peer:5'])
    expect(seen).toEqual([
      {
        type: 'message',
        chatId: 'u_peer',
        message: { id: 'm1', chatId: 'u_peer', text: 'hi' },
      },
    ])

    seen.length = 0
    client.emit('operation', {
      type: 55,
      param1: 'u_chat',
      param2: 'm_read',
      revision: 3,
      createdTime: 50,
    })
    expect(seen).toEqual([
      {
        type: 'operation',
        operation: {
          type: 55,
          chatId: 'u_chat',
          messageId: 'm_read',
          revision: 3,
          createdTime: 50,
        },
      },
    ])

    // RECEIVE_MESSAGE operations are represented by the shaped message event.
    seen.length = 0
    client.emit('operation', {
      type: 26,
      message: { id: 'm2', from: 'u_x', to: 'u_self', toType: 0 },
    })
    expect(seen).toEqual([])

    hub.stop()
  })

  test('falls back to an operation event when the message cannot be shaped', async () => {
    const { service, client } = makeService()
    const seen: BridgeEvent[] = []
    const hub = createBridgeEventHub(service, {
      fetchMessages: async () => [],
    })
    hub.subscribe((event) => seen.push(event))
    client.emit('message', {
      id: 'm9',
      from: 'u_peer',
      to: 'u_self',
      toType: 0,
      createdTime: 42,
    })
    await flush()
    expect(seen).toEqual([
      {
        type: 'operation',
        operation: {
          type: 26,
          chatId: 'u_peer',
          messageId: 'm9',
          revision: null,
          createdTime: 42,
        },
      },
    ])
    hub.stop()
  })

  test('reports session state changes and login requirements', () => {
    const { service, client } = makeService()
    const seen: BridgeEvent[] = []
    const hub = createBridgeEventHub(service, {
      fetchMessages: async () => [],
    })
    hub.subscribe((event) => seen.push(event))
    expect(hub.sessionState()).toEqual({ connected: true, reason: null })

    service.loginRequired = true
    service.loginReason = 'expired'
    service.emit('line:loginRequired', { reason: 'expired' })
    expect(seen.at(-1)).toEqual({
      type: 'session',
      connected: false,
      reason: 'expired',
    })

    seen.length = 0
    service.loginRequired = false
    service.loginReason = null
    service.client = client
    service.emit('state', 'connected')
    expect(seen).toEqual([{ type: 'session', connected: true, reason: null }])

    hub.stop()
  })
})
