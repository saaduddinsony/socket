import { describe, expect, it } from 'vitest'

import {
  assertCron,
  assertEntrypoint,
  assertFiles,
  assertSecretName,
  assertSecretValue,
  assertSlug,
  cleanLogLines,
  FunctionInputError,
  isScheduleDue,
  lastDueTime,
  MAX_FILE_BYTES,
  MAX_FILES,
  nextDueTime,
} from './validate'

describe('assertSlug', () => {
  it('accepts names and refuses pages of the dashboard', () => {
    expect(assertSlug('hello-world')).toBe('hello-world')
    for (const slug of [
      '',
      'new',
      'Secrets',
      'runtime',
      'logs',
      '1a',
      'a/b',
      '../a',
      'a'.repeat(64),
      5,
    ]) {
      expect(() => assertSlug(slug), String(slug)).toThrow(FunctionInputError)
    }
  })
})

describe('assertFiles', () => {
  it('accepts files that include the start file', () => {
    expect(assertFiles({ 'index.ts': 'x', 'lib/a.ts': 'y' }, 'index.ts')).toEqual({
      'index.ts': 'x',
      'lib/a.ts': 'y',
    })
  })
  it('refuses unsafe paths, missing start files and oversized input', () => {
    expect(() => assertFiles({ '../x.ts': '' }, '../x.ts')).toThrow(/not a usable file path/)
    expect(() => assertFiles({ 'a.ts': '' }, 'index.ts')).toThrow(/start file/)
    expect(() => assertFiles({}, 'index.ts')).toThrow(/at least one/)
    expect(() => assertFiles([], 'index.ts')).toThrow(FunctionInputError)
    expect(() => assertFiles({ 'index.ts': 5 }, 'index.ts')).toThrow(/no text/)
    expect(() => assertFiles({ 'index.ts': 'x'.repeat(MAX_FILE_BYTES + 1) }, 'index.ts')).toThrow(
      /larger/
    )
    const many = Object.fromEntries(
      Array.from({ length: MAX_FILES + 1 }, (_, index) => [`f${index}.ts`, ''])
    )
    expect(() => assertFiles(many, 'f0.ts')).toThrow(/up to/)
  })
})

describe('assertEntrypoint', () => {
  it('defaults to index.ts and wants a code file', () => {
    expect(assertEntrypoint(undefined)).toBe('index.ts')
    expect(assertEntrypoint('main.tsx')).toBe('main.tsx')
    expect(() => assertEntrypoint('deno.json')).toThrow(FunctionInputError)
    expect(() => assertEntrypoint('../index.ts')).toThrow(FunctionInputError)
  })
})

describe('secrets', () => {
  it('keeps the names the runtime sets', () => {
    expect(assertSecretName('STRIPE_KEY')).toBe('STRIPE_KEY')
    for (const name of [
      'SUPABASE_URL',
      'SOCKET_X',
      'SB_REGION',
      'DENO_DIR',
      '1A',
      'A-B',
      '',
      'a b',
    ]) {
      expect(() => assertSecretName(name), name).toThrow(FunctionInputError)
    }
  })
  it('wants a value', () => {
    expect(assertSecretValue('A', 'x')).toBe('x')
    expect(() => assertSecretValue('A', '')).toThrow(/no value/)
    expect(() => assertSecretValue('A', 'x'.repeat(40_000))).toThrow(/larger/)
  })
})

describe('schedules', () => {
  it('reads five-field cron lines only', () => {
    expect(assertCron(' */5  * * * * ')).toBe('*/5 * * * *')
    expect(() => assertCron('* * * * * *')).toThrow(/five fields/)
    expect(() => assertCron('every day')).toThrow(FunctionInputError)
    expect(() => assertCron('61 * * * *')).toThrow(/can read/)
    expect(() => assertCron(undefined)).toThrow(FunctionInputError)
  })
  it('finds the last and the next time in UTC', () => {
    const now = new Date('2026-03-01T10:07:30Z')
    expect(lastDueTime('*/5 * * * *', now)?.toISOString()).toBe('2026-03-01T10:05:00.000Z')
    expect(nextDueTime('*/5 * * * *', now)?.toISOString()).toBe('2026-03-01T10:10:00.000Z')
    expect(lastDueTime('0 9 * * *', now)?.toISOString()).toBe('2026-03-01T09:00:00.000Z')
    expect(lastDueTime('nonsense', now)).toBeNull()
  })
  it('counts a tick that lands exactly on the minute', () => {
    const now = new Date('2026-03-01T10:05:00.000Z')
    expect(lastDueTime('*/5 * * * *', now)?.toISOString()).toBe('2026-03-01T10:05:00.000Z')
  })
  it('runs once per due time', () => {
    const now = new Date('2026-03-01T10:07:30Z')
    expect(isScheduleDue('*/5 * * * *', new Date('2026-03-01T10:04:00Z'), now)).toBe(true)
    expect(isScheduleDue('*/5 * * * *', new Date('2026-03-01T10:05:10Z'), now)).toBe(false)
    // Made a moment ago: its first run is the next time, not one in the past
    expect(isScheduleDue('0 9 * * *', new Date('2026-03-01T10:07:00Z'), now)).toBe(false)
  })
})

describe('cleanLogLines', () => {
  const now = new Date('2026-03-01T00:00:00Z')
  it('keeps log lines and normalises what is odd', () => {
    const lines = cleanLogLines(
      [
        {
          slug: 'hello',
          kind: 'request',
          level: 'info',
          message: 'GET /',
          status: 200,
          duration_ms: 12.4,
          at: '2026-02-28T23:59:59Z',
          execution_id: 'abc-123',
        },
        {
          slug: 'hello',
          kind: 'nonsense',
          level: 'loud',
          message: 'x',
          status: 'two',
          at: 'not a date',
        },
      ],
      now
    )
    expect(lines[0]).toEqual({
      slug: 'hello',
      kind: 'request',
      level: 'info',
      message: 'GET /',
      status: 200,
      duration_ms: 12,
      execution_id: 'abc-123',
      at: '2026-02-28T23:59:59.000Z',
    })
    expect(lines[1]).toMatchObject({
      kind: 'log',
      level: 'info',
      status: null,
      at: now.toISOString(),
    })
  })
  it('leaves out what is not a log line and caps the rest', () => {
    expect(cleanLogLines('x')).toEqual([])
    expect(cleanLogLines([null, 5, {}, { slug: '../x', message: 'a' }, { slug: 'a' }])).toEqual([])
    const flood = Array.from({ length: 900 }, () => ({ slug: 'a', message: 'x'.repeat(10_000) }))
    const kept = cleanLogLines(flood)
    expect(kept).toHaveLength(500)
    expect(kept[0].message).toHaveLength(8000)
  })
})
