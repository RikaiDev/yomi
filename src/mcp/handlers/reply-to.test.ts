import { expect, test } from 'bun:test'
import { parseMessage } from '../../line/client/parsers.js'
import { extractReplyTo } from './conversations.js'

const received = { 1: 'u1', 2: 'c1', 3: 2, 4: '200', 10: 'ok' }

test('a received reply names the message it answers', () => {
  const message = parseMessage({ ...received, 21: '100', 22: 3, 24: 1 })
  expect(extractReplyTo(message)).toBe('100')
})

test('a message without a reply relation names none', () => {
  expect(extractReplyTo(parseMessage(received))).toBeNull()
  // A related id alone is not a reply: other relations use the field too.
  expect(
    extractReplyTo(parseMessage({ ...received, 21: '100', 22: 0 })),
  ).toBeNull()
})
