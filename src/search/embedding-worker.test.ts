import { expect, test } from 'bun:test'
import type { Embedder } from './embedder.js'
import { startEmbeddingWorker } from './embedding-worker.js'

/**
 * The index is replaced by a counter: the real worker prunes vectors when it
 * starts, and a test must never reach the person's own index.
 */
test('an empty backlog keeps one timer, however many ticks pass', async () => {
  let ticks = 0
  const worker = startEmbeddingWorker({ modelLabel: 'test' } as Embedder, {
    intervalMs: 10,
    busyGraceMs: 0,
    maxLoad: Number.POSITIVE_INFINITY,
    backlog: () => {
      ticks += 1
      if (ticks > 500) worker.stop()
      return 0
    },
    prune: () => {},
  })
  await new Promise((r) => setTimeout(r, 200))
  worker.stop()
  expect(ticks).toBeGreaterThan(2)
  expect(ticks).toBeLessThanOrEqual(21)
})
