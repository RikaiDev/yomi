/**
 * The local embedding model itself: loading, batching and inference.
 *
 * Only the embedding child process runs this (see ./embedding-child.ts).
 * Inference is synchronous, so calling it in the server process would freeze
 * every client for the length of the batch.
 */

import { homedir } from 'node:os'
import { join } from 'node:path'

const MODEL_ID = 'onnx-community/embeddinggemma-2-ONNX'

type DType = 'q4' | 'q8' | 'fp16' | 'fp32'

/** Most texts in one model run. */
const MAX_BATCH_ROWS = 8
/**
 * Most characters in one model run, counted after padding. Every text is
 * padded to the longest one in its run, so one long message among short ones
 * multiplies the cost of all of them.
 */
const MAX_BATCH_PADDED_CHARS = 1000

/** Minimal tensor shape returned by transformers.js text model. */
interface EmbeddingOutput {
  sentence_embedding: {
    dims: number[]
    data: Float32Array | number[]
  }
}

/** Minimal text-only embedding runtime used by this module. */
export interface TextEmbeddingRuntime {
  tokenizer: (
    texts: string[],
    options?: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>
  model: (inputs: Record<string, unknown>) => Promise<EmbeddingOutput>
}

let runtimePromise: Promise<TextEmbeddingRuntime> | null = null

/**
 * Tokenizer options every batch call uses.
 *
 * Padding and truncation are not optional here: a batch of messages almost
 * never has the same text length, and an unpadded batch makes the tokenizer
 * return ragged tensors that the model refuses ("Unable to create tensor …
 * activate truncation and/or padding"). That failure is quiet in effect —
 * every mixed-length batch throws, so the index stays keyword-only forever
 * while the code looks healthy. With padding enabled, mean pooling still
 * respects the attention mask: the same text embedded on its own and inside a
 * padded batch yields identical vectors.
 */
const TOKENIZER_OPTIONS = { padding: true, truncation: true } as const

/**
 * Resolve embedder dtype from environment, defaulting to q4 for lower memory.
 */
function resolveDType(): DType {
  const raw = (process.env.YOMI_EMBED_DTYPE || 'q4').toLowerCase()
  if (raw === 'q4' || raw === 'q8' || raw === 'fp16' || raw === 'fp32') {
    return raw
  }
  return 'q4'
}

/**
 * Resolve the ONNX Runtime session options.
 *
 * The encoder runs on the CPU of the same machine the user is working on, so
 * the runtime defaults are wrong for it: ONNX Runtime starts one intra-op
 * thread per core, and those threads busy-wait between batches. With several
 * Yomi processes on one Mac that turns a background indexing task into a
 * permanent CPU load and pushes the rest of the machine into swap.
 *
 * One intra-op thread and one inter-op thread keep the encoder predictable: it
 * uses one core, it never spins, and a second process cannot multiply the
 * thread count. The memory arena and the memory pattern planner are off
 * because a background indexer does not need a reusable arena, and holding one
 * costs resident memory the rest of the machine needs.
 *
 * `YOMI_EMBED_THREADS` raises the thread count for a machine that is only
 * running Yomi.
 *
 * @returns Session options for the ONNX Runtime session.
 */
function resolveSessionOptions(): Record<string, unknown> {
  const raw = Number(process.env.YOMI_EMBED_THREADS)
  const threads = Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 1
  const arena = process.env.YOMI_EMBED_MEM_ARENA === '1'
  return {
    intraOpNumThreads: threads,
    interOpNumThreads: 1,
    executionMode: 'sequential',
    enableCpuMemArena: arena,
    enableMemPattern: false,
    graphOptimizationLevel: 'all',
  }
}

/**
 * Lazily load and memoize the text-only EmbeddingGemma 2 runtime.
 * Vision/audio configs are nulled so only the text encoder is loaded.
 */
function getRuntime(): Promise<TextEmbeddingRuntime> {
  if (!runtimePromise) {
    runtimePromise = import('@huggingface/transformers')
      .then(async (mod) => {
        const { AutoConfig, AutoModel, AutoTokenizer, env } = mod as any
        env.cacheDir =
          process.env.YOMI_MODEL_CACHE_DIR ||
          (process.platform === 'darwin'
            ? join(homedir(), 'Library', 'Caches', 'Yomi', 'models')
            : join(process.env.LOCALAPPDATA || homedir(), 'Yomi', 'models'))

        const config = await AutoConfig.from_pretrained(MODEL_ID)
        config.vision_config = null
        config.audio_config = null

        const dtype = resolveDType()
        const [tokenizer, model] = await Promise.all([
          AutoTokenizer.from_pretrained(MODEL_ID),
          AutoModel.from_pretrained(MODEL_ID, {
            config,
            device: 'cpu',
            dtype,
            session_options: resolveSessionOptions(),
          }),
        ])

        return { tokenizer, model } as TextEmbeddingRuntime
      })
      .catch((error) => {
        runtimePromise = null
        throw error
      })
  }
  return runtimePromise
}

/**
 * Split a model output tensor (flat data + dims [batch, hidden]) into one
 * vector per input row.
 */
function splitRows(output: EmbeddingOutput['sentence_embedding']): number[][] {
  const [rows, hidden] = output.dims
  const data = output.data
  const vectors: number[][] = []
  for (let i = 0; i < rows; i++) {
    vectors.push(Array.from(data.slice(i * hidden, (i + 1) * hidden)))
  }
  return vectors
}

/**
 * Group texts into model runs of similar length.
 *
 * @param texts - Texts to embed.
 * @returns Indexes into `texts`, one list per run. A text over the size limit
 *   gets a run of its own.
 */
export function planBatches(texts: string[]): number[][] {
  const order = texts
    .map((_, index) => index)
    .sort((a, b) => texts[a].length - texts[b].length)
  const batches: number[][] = []
  let current: number[] = []
  for (const index of order) {
    // Ascending order makes this text the longest of the run it joins.
    const padded = (current.length + 1) * texts[index].length
    const full =
      current.length >= MAX_BATCH_ROWS || padded > MAX_BATCH_PADDED_CHARS
    if (full && current.length > 0) {
      batches.push(current)
      current = []
    }
    current.push(index)
  }
  if (current.length > 0) batches.push(current)
  return batches
}

/**
 * Embed formatted texts.
 *
 * @param texts - Texts with their retrieval prefix already applied.
 * @returns One vector per text, in the same order.
 */
export async function embedTexts(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return []
  const runtime = await getRuntime()
  const vectors: number[][] = new Array(texts.length)
  for (const batch of planBatches(texts)) {
    const inputs = await runtime.tokenizer(
      batch.map((index) => texts[index]),
      TOKENIZER_OPTIONS,
    )
    const output = await runtime.model(inputs)
    const rows = splitRows(output.sentence_embedding)
    batch.forEach((index, row) => {
      vectors[index] = rows[row]
    })
  }
  return vectors
}

/**
 * Install a stand-in runtime, for tests that exercise the batching without
 * downloading the model. Passing null restores the real runtime.
 *
 * @param runtime - Runtime to use, or null to go back to the real one.
 */
export function setEmbeddingRuntimeForTesting(
  runtime: TextEmbeddingRuntime | null,
): void {
  runtimePromise = runtime ? Promise.resolve(runtime) : null
}

/** Label stored with every vector, so a model change re-embeds the index. */
export function embeddingModelLabel(): string {
  return `${MODEL_ID}:${resolveDType()}:text`
}
