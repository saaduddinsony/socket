import { describe, expect, it } from 'vitest'

import {
  changedFiles,
  curlExample,
  describeCron,
  filePathProblem,
  formatDuration,
  looksLikeEnvText,
  parseEnvText,
  secretNameProblem,
  slugFromName,
  slugProblem,
  sortFilePaths,
  statusVariant,
} from './ServerFunctions.utils'

describe('slugFromName', () => {
  it('turns a title into a name a function can have', () => {
    expect(slugFromName('Send welcome email')).toBe('send-welcome-email')
    expect(slugFromName('  2 fast 2 Furious!! ')).toBe('fast-2-furious')
    expect(slugFromName('héllo wörld')).toBe('hello-world')
    expect(slugFromName('a'.repeat(100))).toHaveLength(63)
  })
})

describe('slugProblem', () => {
  it('accepts a usable name', () => {
    expect(slugProblem('hello-world_2')).toBeNull()
  })
  it('refuses what the server refuses', () => {
    expect(slugProblem('')).toMatch(/name/)
    expect(slugProblem('1abc')).toMatch(/letter/)
    expect(slugProblem('a b')).toMatch(/letter/)
    expect(slugProblem('secrets')).toMatch(/Socket uses/)
    expect(slugProblem('New')).toMatch(/Socket uses/)
    expect(slugProblem('hello', ['hello'])).toMatch(/already/)
  })
})

describe('filePathProblem', () => {
  it('accepts files and folders', () => {
    expect(filePathProblem('lib/util.ts')).toBeNull()
    expect(filePathProblem('deno.json')).toBeNull()
  })
  it('refuses paths that leave the function', () => {
    expect(filePathProblem('../x.ts')).not.toBeNull()
    expect(filePathProblem('/etc/passwd')).not.toBeNull()
    expect(filePathProblem('a//b.ts')).not.toBeNull()
    expect(filePathProblem('a b.ts')).not.toBeNull()
    expect(filePathProblem('index.ts', ['index.ts'])).toMatch(/already/)
  })
})

describe('secretNameProblem', () => {
  it('keeps the names Socket sets', () => {
    expect(secretNameProblem('STRIPE_KEY')).toBeNull()
    expect(secretNameProblem('SUPABASE_URL')).toMatch(/set by Socket/)
    expect(secretNameProblem('SOCKET_X')).toMatch(/set by Socket/)
    expect(secretNameProblem('1X')).not.toBeNull()
    expect(secretNameProblem('A-B')).not.toBeNull()
  })
})

describe('parseEnvText', () => {
  it('reads pairs, quotes, export and comments', () => {
    const { secrets, skipped } = parseEnvText(
      [
        '# keys',
        'A=1',
        'export B="two words"',
        "C='x#y'",
        'D=plain # note',
        '',
        'nonsense',
        'E=',
      ].join('\n')
    )
    expect(secrets).toEqual([
      { name: 'A', value: '1' },
      { name: 'B', value: 'two words' },
      { name: 'C', value: 'x#y' },
      { name: 'D', value: 'plain' },
    ])
    expect(skipped).toEqual(['nonsense', 'E='])
  })
  it('keeps "=" inside a value and lets the last pair win', () => {
    expect(parseEnvText('URL=postgres://a:b@c/d?x=1\nURL=second').secrets).toEqual([
      { name: 'URL', value: 'second' },
    ])
  })
  it('tells one value from several lines', () => {
    expect(looksLikeEnvText('A=1\nB=2')).toBe(true)
    expect(looksLikeEnvText('sk_live_abc=def')).toBe(true)
    expect(looksLikeEnvText('just a value')).toBe(false)
    expect(looksLikeEnvText('eyJhbGciOi.abc')).toBe(false)
  })
})

describe('describeCron', () => {
  it('says a schedule in words', () => {
    expect(describeCron('*/5 * * * *')).toBe('Every 5 minutes')
    expect(describeCron('0 9 * * 1')).toMatch(/09:00.*Monday/)
  })
  it('answers null for what is not a five-field line', () => {
    expect(describeCron('* * * *')).toBeNull()
    expect(describeCron('* * * * * *')).toBeNull()
    expect(describeCron('a b c d e')).toBeNull()
  })
})

describe('small helpers', () => {
  it('formats run times', () => {
    expect(formatDuration(12)).toBe('12 ms')
    expect(formatDuration(1234)).toBe('1.23 s')
    expect(formatDuration(61_000)).toBe('1 min 1 s')
    expect(formatDuration(null)).toBe('')
  })
  it('lists changed, added and removed files', () => {
    expect(changedFiles({ a: '1', b: '2', c: '3' }, { a: '1', b: 'x', d: '4' })).toEqual([
      'b',
      'c',
      'd',
    ])
    expect(changedFiles({ a: '1' }, { a: '1' })).toEqual([])
  })
  it('puts the start file first and folders last', () => {
    expect(sortFilePaths(['lib/a.ts', 'z.ts', 'index.ts', 'deno.json'], 'index.ts')).toEqual([
      'index.ts',
      'deno.json',
      'z.ts',
      'lib/a.ts',
    ])
  })
  it('colours a status', () => {
    expect(statusVariant(200)).toBe('success')
    expect(statusVariant(404)).toBe('warning')
    expect(statusVariant(500)).toBe('destructive')
    expect(statusVariant(null)).toBe('default')
  })
  it('leaves the token out of the example for a public function', () => {
    expect(curlExample('https://x/functions/v1', 'hook', false)).not.toMatch(/Authorization/)
    expect(curlExample('https://x/functions/v1', 'hook', true)).toMatch(/Authorization: Bearer/)
  })
})
