/**
 * Yomi's default semantic-search embedder — a local, offline ONNX model
 * via transformers.js (@huggingface/transformers), used when no host app
 * injects its own Embedder (see ./embedder.ts).
 *
 * Model: onnx-community/embeddinggemma-2-ONNX (Google EmbeddingGemma 2).
 * Text-only path is loaded for LINE message/search workloads (vision and
 * audio encoders are disabled to reduce download and resident memory).
 *
 * Retrieval convention (EmbeddingGemma 2):
 * - query:  `task: search result | query: {query}`
 * - document/message: `title: none | text: {content}`
 * The query gets the task prefix; stored documents do not use the query
 * instruction. Embeddings are mean-pooled and L2-normalized (768-dim).
 *
 * The model runs in a child process (./embedding-process.ts), never in the
 * process that serves clients.
 */

import type { Embedder } from './embedder.js'
import { embeddingModelLabel } from './embedding-model.js'
import { EmbeddingProcess } from './embedding-process.js'

const QUERY_PREFIX = 'task: search result | query: '
const DOCUMENT_PREFIX = 'title: none | text: '

/**
 * Format a stored message/document for EmbeddingGemma 2 retrieval.
 */
function formatDocument(text: string): string {
  return `${DOCUMENT_PREFIX}${text ?? ''}`
}

/**
 * Default Yomi embedder backed by transformers.js/ONNX (EmbeddingGemma 2),
 * running locally after first model download. Model load is lazy.
 */
export class DefaultEmbedder implements Embedder {
  readonly modelLabel = embeddingModelLabel()

  constructor(private readonly process = new EmbeddingProcess()) {}

  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) {
      return []
    }
    return this.process.embed(texts.map(formatDocument))
  }

  async embedQuery(query: string): Promise<number[]> {
    const [vector] = await this.process.embed([`${QUERY_PREFIX}${query}`])
    return vector
  }
}

let defaultEmbedder: DefaultEmbedder | null = null

/**
 * Get the process-wide singleton DefaultEmbedder instance.
 */
export function getDefaultEmbedder(): DefaultEmbedder {
  if (!defaultEmbedder) {
    defaultEmbedder = new DefaultEmbedder()
  }
  return defaultEmbedder
}
