import { expect, test } from 'bun:test'

import {
  embedTexts,
  planBatches,
  setEmbeddingRuntimeForTesting,
} from './embedding-model.js'

/**
 * The tokenizer must be told to pad and truncate.
 *
 * A batch of real messages almost never has the same text length, and an
 * unpadded batch makes the model refuse the ragged tensor outright — so the
 * embedding backlog silently never drains. This test pins the options the
 * embedder passes, without downloading the 197 MB model.
 */
test('every batch call pads and truncates the tokenizer input', async () => {
  const seen: { texts: string[]; options?: Record<string, unknown> }[] = []
  setEmbeddingRuntimeForTesting({
    async tokenizer(texts: string[], options?: Record<string, unknown>) {
      seen.push({ texts, options })
      return { input_ids: [[1, 2, 3]] }
    },
    async model() {
      return {
        sentence_embedding: {
          dims: [2, 4],
          data: new Float32Array([1, 0, 0, 1, 0, 1, 0, 1]),
        },
      }
    },
  })

  try {
    const vectors = await embedTexts(['短', '長一點的文字內容測試'])
    expect(vectors).toHaveLength(2)
    expect(vectors[0]).toHaveLength(4)

    expect(seen).toHaveLength(1)
    expect(seen[0].options?.padding).toBe(true)
    expect(seen[0].options?.truncation).toBe(true)
  } finally {
    setEmbeddingRuntimeForTesting(null)
  }
})

test('a long text never pads the short ones, and no text is lost', () => {
  const texts = [
    '長'.repeat(2000),
    ...Array(20).fill('短訊息'),
    '中'.repeat(400),
  ]
  const batches = planBatches(texts)
  expect(batches.flat().sort((a, b) => a - b)).toEqual(texts.map((_, i) => i))
  expect(batches).toContainEqual([0])
  for (const batch of batches) {
    const longest = Math.max(...batch.map((index) => texts[index].length))
    expect(batch.length).toBeLessThanOrEqual(8)
    expect(batch.length === 1 || batch.length * longest <= 1000).toBe(true)
  }
})

test('vectors come back in the order of the input', async () => {
  let lengths: number[] = []
  setEmbeddingRuntimeForTesting({
    async tokenizer(texts: string[]) {
      lengths = texts.map((text) => text.length)
      return {}
    },
    async model() {
      return {
        sentence_embedding: { dims: [lengths.length, 1], data: [...lengths] },
      }
    },
  })
  try {
    const texts = ['x'.repeat(900), 'x', 'x'.repeat(700), 'xx']
    expect(await embedTexts(texts)).toEqual([[900], [1], [700], [2]])
  } finally {
    setEmbeddingRuntimeForTesting(null)
  }
})
