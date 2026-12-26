/**
 * Parent side of the embedding child process.
 *
 * ONNX inference is synchronous: while the model runs, the thread it runs on
 * does nothing else. On the server's main thread that freezes every client for
 * the length of the batch, and a long message is enough to trip the daemon's
 * stall watchdog. The model therefore lives in its own process, and this class
 * is the only way to reach it.
 */

import { type ChildProcess, fork } from 'node:child_process'
import { existsSync } from 'node:fs'
import { extname } from 'node:path'
import { fileURLToPath } from 'node:url'

/** One batch of already formatted texts to embed. */
export interface EmbeddingRequest {
  id: number
  texts: string[]
}

/** The answer to one request: its vectors, or why there are none. */
export type EmbeddingResponse =
  | { id: number; vectors: number[][] }
  | { id: number; error: string }

interface PendingRequest {
  resolve: (vectors: number[][]) => void
  reject: (error: Error) => void
}

/** Path of the child entry next to this module, as source or as build output. */
export function embeddingChildEntry(): string {
  const here = fileURLToPath(import.meta.url)
  return fileURLToPath(
    new URL(`./embedding-child${extname(here)}`, import.meta.url),
  )
}

/**
 * Lazily started embedding process. A process that dies fails the requests it
 * held, and the next request starts a new one.
 */
export class EmbeddingProcess {
  private child: ChildProcess | null = null
  private nextId = 1
  private readonly pending = new Map<number, PendingRequest>()

  constructor(private readonly entry: string = embeddingChildEntry()) {}

  /** Pid of the running child, or null when none is running. */
  get pid(): number | null {
    return this.child?.pid ?? null
  }

  /**
   * Embed formatted texts in the child process.
   *
   * @param texts - Texts with their retrieval prefix already applied.
   * @returns One vector per text, in the same order.
   */
  embed(texts: string[]): Promise<number[][]> {
    return new Promise((resolve, reject) => {
      const child = this.child ?? this.start()
      const id = this.nextId++
      this.pending.set(id, { resolve, reject })
      this.holdOpen(child, true)
      const request: EmbeddingRequest = { id, texts }
      child.send(request, (error) => {
        if (error) this.settle(child, id, (entry) => entry.reject(error))
      })
    })
  }

  /** Stop the child process, if one is running. */
  stop(): void {
    this.child?.kill()
  }

  private start(): ChildProcess {
    // npm can replace an npx cache directory underneath a running daemon
    // (for example while updating @rikaidev/yomi). Forking then dumps a raw
    // MODULE_NOT_FOUND stack into the daemon log; fail the request with an
    // actionable message instead, and let the worker back off.
    if (!existsSync(this.entry)) {
      throw new Error(
        `Embedding process entry is missing: ${this.entry} (the running install may have been replaced; restart the daemon)`,
      )
    }
    const child = fork(this.entry, [], {
      // stdout carries the MCP protocol in a stdio server, so the child must
      // not inherit it.
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      execArgv: [],
    })
    this.child = child
    child.on('message', (message) => {
      const response = message as EmbeddingResponse
      this.settle(child, response.id, (entry) => {
        if ('error' in response) entry.reject(new Error(response.error))
        else entry.resolve(response.vectors)
      })
    })
    child.on('error', (error) => this.abandon(child, error))
    child.on('exit', (code, signal) =>
      this.abandon(
        child,
        new Error(`Embedding process exited (${signal ?? code})`),
      ),
    )
    return child
  }

  private settle(
    child: ChildProcess,
    id: number,
    finish: (entry: PendingRequest) => void,
  ): void {
    const entry = this.pending.get(id)
    if (!entry) return
    this.pending.delete(id)
    if (this.pending.size === 0) this.holdOpen(child, false)
    finish(entry)
  }

  /** Fail everything a dead child still owed, exactly once per child. */
  private abandon(child: ChildProcess, error: Error): void {
    if (this.child !== child) return
    this.child = null
    const entries = [...this.pending.values()]
    this.pending.clear()
    for (const entry of entries) entry.reject(error)
  }

  /**
   * Keep the parent running only while it waits for an answer. An idle child
   * must never stop a one-shot command from finishing.
   */
  private holdOpen(child: ChildProcess, hold: boolean): void {
    if (hold) {
      child.ref()
      child.channel?.ref?.()
    } else {
      child.unref()
      child.channel?.unref?.()
    }
  }
}
