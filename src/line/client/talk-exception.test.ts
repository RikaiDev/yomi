import { describe, expect, test } from 'bun:test'
import { normalizeTalkException } from './index.js'

describe('normalizeTalkException', () => {
  test('maps LINE abuse-block code 35 to ABUSE_BLOCK', () => {
    const result = normalizeTalkException({ 1: 35, 2: 'request blocked' })
    expect(result.code).toBe('ABUSE_BLOCK')
    expect(result.rawCode).toBe(35)
    expect(result.message).toBe('request blocked')
  })

  test('keeps the existing NOT_FOUND mapping', () => {
    expect(normalizeTalkException({ 1: 5, 2: 'Cannot find' }).code).toBe(
      'NOT_FOUND',
    )
  })

  test('leaves unmapped numeric codes as strings', () => {
    expect(normalizeTalkException({ 1: 36, 2: 'not friend' }).code).toBe('36')
  })
})
