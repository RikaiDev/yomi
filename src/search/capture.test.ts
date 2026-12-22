import { expect, test } from 'bun:test'

import type { LineProtocolService } from '../line/core/service.js'
import { catchUp } from './capture.js'

test('a catch-up with nothing to read never touches LINE', async () => {
  const service = new Proxy({} as LineProtocolService, {
    get: (_target, key) => {
      throw new Error(`unexpected use of service.${String(key)}`)
    },
  })
  expect(await catchUp(service, [])).toEqual({
    chatsScanned: 0,
    messagesIndexed: 0,
  })
})
