import { expect, test } from 'bun:test'
import type { LineProtocolService } from '../line/core/service.js'
import { executeBridgeCommand } from './commands.js'

test('desktop-inbox reports a disconnected daemon session without a LINE client', async () => {
  const service = {
    client: null,
    loginRequired: false,
    loginReason: null,
  } as unknown as LineProtocolService
  const result = await executeBridgeCommand(service, 'desktop-inbox', [])
  expect(result.exitCode).toBe(0)
  expect(JSON.parse(result.stdout)).toEqual({
    session: { connected: false, reason: 'unavailable' },
    chats: [],
  })
})

test('send-message uses the shared mention builder and returns the message id', async () => {
  let captured: any = null
  const service = {
    client: {},
    loginRequired: false,
    sendMessage: async (chatId: string, text: string, metadata: any) => {
      captured = { chatId, text, metadata }
      return { id: 'm-1' }
    },
  } as unknown as LineProtocolService
  const result = await executeBridgeCommand(
    service,
    'send-message',
    ['c-group', 'hi', '@Bob'],
    { mentions: [{ mid: 'u-bob', name: 'Bob' }] },
  )
  expect(result.exitCode).toBe(0)
  expect(JSON.parse(result.stdout)).toEqual({ sent: true, messageId: 'm-1' })
  expect(captured.chatId).toBe('c-group')
  expect(captured.text).toBe('hi @Bob')
  expect(JSON.parse(captured.metadata.MENTION)).toEqual({
    MENTIONEES: [{ S: '3', E: '7', M: 'u-bob' }],
  })
})

test('bridge commands reject missing arguments without touching the service', async () => {
  const result = await executeBridgeCommand(
    {} as LineProtocolService,
    'sticker-previews',
    [],
  )
  expect(result.exitCode).toBe(1)
  expect(result.stdout).toBe('')
  expect(JSON.parse(result.stderr)).toEqual({ error: 'packageId required' })
})

test('an unconnected session returns an empty message list like the old CLI', async () => {
  const result = await executeBridgeCommand(
    { client: null, loginRequired: false } as unknown as LineProtocolService,
    'messages',
    ['u-chat'],
  )
  expect(result.exitCode).toBe(0)
  expect(JSON.parse(result.stdout)).toEqual([])
})
