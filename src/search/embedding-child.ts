/**
 * Entry of the embedding child process (see ./embedding-process.ts).
 *
 * It answers one request at a time, runs below normal priority because the
 * user's own work comes first, and lives only as long as its parent: when the
 * channel closes, for whatever reason, it exits instead of keeping a loaded
 * model in memory.
 */

import { setPriority } from 'node:os'
import { embedTexts } from './embedding-model.js'
import type {
  EmbeddingRequest,
  EmbeddingResponse,
} from './embedding-process.js'

const LOW_PRIORITY = 10

try {
  setPriority(LOW_PRIORITY)
} catch {
  // A platform that refuses a lower priority still has to embed.
}

let queue: Promise<void> = Promise.resolve()

async function answer(request: EmbeddingRequest): Promise<void> {
  let response: EmbeddingResponse
  try {
    response = { id: request.id, vectors: await embedTexts(request.texts) }
  } catch (error: any) {
    response = { id: request.id, error: error?.message ?? String(error) }
  }
  process.send?.(response)
}

process.on('message', (message) => {
  queue = queue.then(() => answer(message as EmbeddingRequest))
})
process.on('disconnect', () => process.exit(0))
