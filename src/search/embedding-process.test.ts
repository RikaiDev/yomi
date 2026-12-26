import { afterEach, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { DefaultEmbedder } from './default-embedder.js'
import { EmbeddingProcess } from './embedding-process.js'

/** A child that speaks the protocol without loading the model. */
const entry = join(
  mkdtempSync(join(tmpdir(), 'yomi-embed-child-')),
  'child.mjs',
)
writeFileSync(
  entry,
  `process.on('message', ({ id, texts }) => {
    if (texts[0].includes('crash')) process.exit(3)
    if (texts[0].includes('refuse')) return process.send({ id, error: 'no model' })
    process.send({ id, vectors: texts.map((text) => [text.length]) })
  })
  process.on('disconnect', () => process.exit(0))
`,
)

let running: EmbeddingProcess | null = null
function start(): EmbeddingProcess {
  running = new EmbeddingProcess(entry)
  return running
}
afterEach(() => {
  running?.stop()
  running = null
})

test('answers go to the request they belong to', async () => {
  const embedding = start()
  const answers = await Promise.all([
    embedding.embed(['a', 'bb']),
    embedding.embed(['ccc']),
  ])
  expect(answers).toEqual([[[1], [2]], [[3]]])
})

test('a missing child entry rejects with an actionable error and no process', async () => {
  const embedding = new EmbeddingProcess(
    join(tmpdir(), 'yomi-missing-child.mjs'),
  )
  await expect(embedding.embed(['x'])).rejects.toThrow(
    'Embedding process entry is missing',
  )
  expect(embedding.pid).toBeNull()
})

test('a model error rejects its request and keeps the process', async () => {
  const embedding = start()
  await expect(embedding.embed(['refuse'])).rejects.toThrow('no model')
  const { pid } = embedding
  expect(await embedding.embed(['ok'])).toEqual([[2]])
  expect(embedding.pid).toBe(pid)
})

test('a crash rejects the waiting request and the next one recovers', async () => {
  const embedding = start()
  await expect(embedding.embed(['crash'])).rejects.toThrow('exited')
  expect(await embedding.embed(['ok'])).toEqual([[2]])
})

test('documents and queries carry their retrieval prefix', async () => {
  const embedder = new DefaultEmbedder(start())
  expect(await embedder.embed(['x'])).toEqual([
    ['title: none | text: x'.length],
  ])
  expect(await embedder.embedQuery('x')).toEqual([
    'task: search result | query: x'.length,
  ])
})

test('the real child exits when its parent is killed', async () => {
  const module = fileURLToPath(
    new URL('./embedding-process.ts', import.meta.url),
  )
  const parent = spawn(
    process.execPath,
    [
      '-e',
      `const { EmbeddingProcess } = await import(${JSON.stringify(module)})
       const embedding = new EmbeddingProcess()
       await embedding.embed([])
       console.log(embedding.pid)
       setInterval(() => {}, 1000)`,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  )
  const pid = await new Promise<number>((resolve) => {
    parent.stdout.once('data', (data) => resolve(Number(String(data))))
  })
  expect(pid).toBeGreaterThan(0)
  process.kill(pid, 0)
  parent.kill('SIGKILL')
  const deadline = Date.now() + 10_000
  let alive = true
  while (alive && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50))
    try {
      process.kill(pid, 0)
    } catch {
      alive = false
    }
  }
  expect(alive).toBe(false)
}, 20_000)
