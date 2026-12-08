/**
 * Unit tests for the tool-result size cap.
 */

import { describe, expect, test } from 'bun:test'
import { capToolResultSize, resolveToolResultBudget } from './result-cap.js'

function textResult(text: string, isError = false) {
  return {
    content: [{ type: 'text' as const, text }],
    ...(isError ? { isError: true } : {}),
  }
}

describe('capToolResultSize', () => {
  test('small results pass through untouched (same reference)', () => {
    const result = textResult('x'.repeat(1000))
    expect(capToolResultSize(result, 1024 * 1024)).toBe(result)
  })

  test('an under-budget non-text result is untouched', () => {
    const result = {
      content: [
        {
          type: 'image' as const,
          data: 'A'.repeat(1024),
          mimeType: 'image/png',
        },
      ],
    }
    expect(capToolResultSize(result, 1024 * 1024)).toBe(result)
  })

  test('an oversized text block is shrunk under budget with a notice', () => {
    const original = 'line\n'.repeat(1024 * 1024) // ~5MB of text
    const result = textResult(original)
    const budget = 1024 * 1024
    const capped = capToolResultSize(result, budget) as {
      content: [{ type: 'text'; text: string }]
      isError?: boolean
    }
    expect(capped).not.toBe(result)
    const text = capped.content[0]?.text ?? ''
    expect(text.length).toBeLessThan(original.length)
    expect(text).toContain('[yomi: result truncated')
    expect(text).toContain('exceeds the 1.0 MiB transport limit')
    // The truncated result itself must now fit the budget on the wire.
    expect(
      Buffer.byteLength(JSON.stringify(capped), 'utf8'),
    ).toBeLessThanOrEqual(budget)
    // Original untouched (no in-place mutation of the handler's value).
    expect(result.content[0]!.text).toBe(original)
  })

  test('truncation drops a trailing partial line rather than cutting mid-line', () => {
    const original = Array.from(
      { length: 200_000 },
      (_, i) => `msg ${i}: data`,
    ).join('\n')
    const budget = 256 * 1024
    const capped = capToolResultSize(textResult(original), budget) as {
      content: [{ type: 'text'; text: string }]
    }
    const text = capped.content[0]!.text
    const withoutNotice = text.slice(0, text.indexOf('\n\n[yomi:'))
    expect(withoutNotice.endsWith(': data')).toBe(true)
  })

  test('isError results are capped too (the cap is size-based, not status-based)', () => {
    const result = textResult('err '.repeat(1024 * 1024), true)
    const capped = capToolResultSize(result, 256 * 1024) as {
      isError?: boolean
      content: [{ type: 'text'; text: string }]
    }
    expect(capped.isError).toBe(true)
    expect(capped.content[0]!.text).toContain('[yomi: result truncated')
  })

  test('multi-block results shrink the largest block and keep the others', () => {
    const result = {
      content: [
        { type: 'text' as const, text: 'small summary' },
        { type: 'text' as const, text: 'x'.repeat(4 * 1024 * 1024) },
      ],
    }
    const budget = 1024 * 1024
    const capped = capToolResultSize(result, budget) as {
      content: [{ type: 'text'; text: string }, { type: 'text'; text: string }]
    }
    expect(capped.content[0]!.text).toBe('small summary')
    expect(capped.content[1]!.text).toContain('[yomi: result truncated')
    expect(
      Buffer.byteLength(JSON.stringify(capped), 'utf8'),
    ).toBeLessThanOrEqual(budget)
  })

  test('a result with no shrinkable text block comes back as an honest error', () => {
    const result = {
      content: [
        {
          type: 'image' as const,
          data: 'A'.repeat(2 * 1024 * 1024),
          mimeType: 'image/png',
        },
      ],
    }
    const capped = capToolResultSize(result, 256 * 1024) as {
      isError?: boolean
      content: [{ type: 'text'; text: string }]
    }
    expect(capped.isError).toBe(true)
    expect(capped.content[0]!.text).toContain(
      'exceeded the 256.0 KiB transport limit',
    )
    expect(capped.content[0]!.text).toContain('preview mode')
  })

  test('non-object and content-less results pass through', () => {
    expect(capToolResultSize(null, 1024)).toBeNull()
    expect(capToolResultSize('plain', 1024)).toBe('plain')
    expect(capToolResultSize({ other: true }, 1024)).toEqual({ other: true })
  })
})

describe('resolveToolResultBudget', () => {
  test('default budget sits under the 16 MiB client kill line', () => {
    expect(resolveToolResultBudget()).toBeLessThanOrEqual(16 * 1024 * 1024)
  })

  test('YOMI_MAX_TOOL_RESULT_BYTES overrides; garbage falls back to default', () => {
    const original = process.env.YOMI_MAX_TOOL_RESULT_BYTES
    try {
      process.env.YOMI_MAX_TOOL_RESULT_BYTES = '1024'
      expect(resolveToolResultBudget()).toBe(1024)
      process.env.YOMI_MAX_TOOL_RESULT_BYTES = 'not-a-number'
      expect(resolveToolResultBudget()).toBeGreaterThan(1024 * 1024)
      process.env.YOMI_MAX_TOOL_RESULT_BYTES = '-5'
      expect(resolveToolResultBudget()).toBeGreaterThan(1024 * 1024)
      delete process.env.YOMI_MAX_TOOL_RESULT_BYTES
      expect(resolveToolResultBudget()).toBeGreaterThan(1024 * 1024)
    } finally {
      if (original === undefined) delete process.env.YOMI_MAX_TOOL_RESULT_BYTES
      else process.env.YOMI_MAX_TOOL_RESULT_BYTES = original
    }
  })
})
