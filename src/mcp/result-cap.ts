/**
 * Tool-result size cap — the Lung boundary of the MCP interface.
 *
 * One oversized tool response tears the whole connection down: OpenCode kills
 * a stdio transport when a single stdout frame passes 16 MiB ("wrote more than
 * 16 MiB to stdout without a message boundary"), observed on bulk message
 * reads over a 7k+ message index — every OTHER tool call dies with it. The
 * interface must regulate its own output volume.
 *
 * Applied once at the `tools/call` boundary (single owner), so standalone,
 * daemon-socket, and HTTP paths all share it. Over budget → shrink the largest
 * text block and tell the model, truthfully, what happened and how to get the
 * rest — a truncated answer with a notice beats a dead connection.
 *
 * Measure the FINAL serialized form, not the pre-serialization string: JSON
 * escaping expands the frame (TOON output is newline-heavy, so `\n` doubles),
 * and non-ASCII text widens again in UTF-8. Wire bytes are what the client
 * counts.
 */

import type {
  CallToolResult,
  InputRequiredResult,
} from '@modelcontextprotocol/server'

/** Default frame budget: under the client's 16 MiB kill line with envelope headroom. */
const DEFAULT_MAX_TOOL_RESULT_BYTES = 12 * 1024 * 1024

const MAX_SHRINK_PASSES = 3

/**
 * Resolve the byte budget for one serialized tool result.
 *
 * `YOMI_MAX_TOOL_RESULT_BYTES` overrides the default; unset, empty, or
 * non-positive values fall back to the default rather than disabling the cap
 * — an unbounded frame is the failure this cap exists to prevent.
 */
export function resolveToolResultBudget(): number {
  const raw = process.env.YOMI_MAX_TOOL_RESULT_BYTES
  const parsed = raw !== undefined && raw !== '' ? parseInt(raw, 10) : NaN
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_MAX_TOOL_RESULT_BYTES
}

interface TextBlock {
  type: 'text'
  text: string
}

interface CappableResult {
  content: unknown[]
  isError?: boolean
  [key: string]: unknown
}

function asCappable(
  result: CallToolResult | InputRequiredResult,
): CappableResult | null {
  if (typeof result !== 'object' || result === null) return null
  const candidate = result as { content?: unknown }
  return Array.isArray(candidate.content) ? (result as CappableResult) : null
}

function textBlocks(content: unknown[]): TextBlock[] {
  return content.filter(
    (block): block is TextBlock =>
      typeof block === 'object' &&
      block !== null &&
      (block as TextBlock).type === 'text' &&
      typeof (block as TextBlock).text === 'string',
  )
}

function wireBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${bytes} B`
}

function truncationNotice(
  serializedBytes: number,
  budgetBytes: number,
  keptChars: number,
  originalChars: number,
): string {
  return (
    `\n\n[yomi: result truncated — serialized size ${formatBytes(serializedBytes)} ` +
    `exceeds the ${formatBytes(budgetBytes)} transport limit; showing the first ` +
    `${formatBytes(keptChars)} of ${formatBytes(originalChars)} in this block. ` +
    'Narrow the query (smaller limit / shorter time range) to retrieve the rest.]'
  )
}

/**
 * Cap one serialized tool result at the transport budget.
 *
 * Fast path: when the total text is far under the budget even after worst-case
 * escaping and UTF-8 widening, the result passes untouched — no serialization
 * cost on the common call. Over budget → shrink the largest text block
 * (proportionally, with safety margin), re-measure the real wire size, and
 * iterate a bounded number of passes. A result that still cannot fit (no text
 * block to shrink, e.g. a giant inline image) comes back as an honest error
 * telling the model how to retry smaller — never silently dropped, never an
 * oversized frame.
 *
 * @param result - The tool handler's return value.
 * @param budgetBytes - Serialized wire-size budget (default via
 *   `resolveToolResultBudget`).
 * @returns The original result when it fits; a truncated or error result when
 *   it does not.
 */
export function capToolResultSize(
  result: CallToolResult | InputRequiredResult,
  budgetBytes: number = resolveToolResultBudget(),
): CallToolResult | InputRequiredResult {
  const cappable = asCappable(result)
  if (!cappable) return result

  let current: CappableResult = cappable
  for (let pass = 0; pass < MAX_SHRINK_PASSES; pass++) {
    // Measure the real wire size every pass: escaping (~2x on newline-heavy
    // TOON), UTF-8 widening (~3x on CJK), and non-text blocks (inline base64
    // media) all make any cheaper character-count pre-check wrong.
    const size = wireBytes(current)
    if (size <= budgetBytes)
      return current as CallToolResult | InputRequiredResult

    const blocks = textBlocks(current.content)
    if (blocks.length === 0) break
    const largest = blocks.reduce((a, b) =>
      b.text.length > a.text.length ? b : a,
    )
    const keepChars = Math.max(
      1,
      Math.floor((largest.text.length * budgetBytes * 0.8) / size),
    )
    if (keepChars >= largest.text.length) break // cannot shrink further
    const kept = largest.text.slice(0, keepChars)
    const nextText =
      kept.replace(/\n[^\n]*$/, '') +
      truncationNotice(size, budgetBytes, keepChars, largest.text.length)
    current = {
      ...current,
      content: current.content.map((block) =>
        block === largest ? { ...largest, text: nextText } : block,
      ),
    }
  }

  const finalSize = wireBytes(current)
  if (finalSize <= budgetBytes)
    return current as CallToolResult | InputRequiredResult
  return {
    content: [
      {
        type: 'text' as const,
        text:
          `Tool result exceeded the ${formatBytes(budgetBytes)} transport limit ` +
          `(serialized size ${formatBytes(finalSize)}) and could not be delivered. ` +
          'Narrow the query — smaller limit, shorter time range, or preview mode ' +
          'for media — and retry.',
      },
    ],
    isError: true,
  }
}
