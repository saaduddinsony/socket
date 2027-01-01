import { describe, expect, it } from 'vitest'

import { BundleError } from './bundle'
import { BundleConflictError, functionFiles, planFunctions, type KeptFunction } from './bundle-functions'

const hello: KeptFunction = {
  slug: 'hello',
  name: 'Say hello',
  entrypoint: 'index.ts',
  verify_jwt: false,
  files: { 'index.ts': 'a', 'lib/word.ts': 'b', '@lib/x.ts': 'c', '.env': 'KEY=hush' },
}

const arrives = (files: Record<string, string>) => ({
  list: JSON.parse(files['functions/functions.json']),
  secrets: JSON.parse(files['functions/secrets.json']),
  files,
})
const empty = { functions: [], secrets: [] }

describe('functions that leave', () => {
  it('lie in a folder of their own, and a name that does not fit travels in the list', () => {
    const files = functionFiles([hello], ['B', 'A'])
    expect(files['functions/hello/index.ts']).toBe('a')
    expect(files['functions/hello/lib/word.ts']).toBe('b')
    expect(JSON.parse(files['functions/functions.json'])).toEqual([
      {
        slug: 'hello',
        name: 'Say hello',
        entrypoint: 'index.ts',
        verify_jwt: false,
        files: { '@lib/x.ts': 'c' },
        left_out: ['.env'],
      },
    ])
    expect(JSON.parse(files['functions/secrets.json'])).toEqual(['A', 'B'])
  })

  it.each(['.env', '.env.local', 'lib/.ENV', 'a/b/.env.production'])('%s stays', (path) => {
    const files = functionFiles([{ ...hello, files: { 'index.ts': 'a', [path]: 'hush' } }], [])
    expect(JSON.stringify(files)).not.toContain('hush')
  })
})

describe('functions that arrive', () => {
  const files = functionFiles([hello], ['KEY'])

  it('are the ones that left, without the file that stayed', () => {
    const { write, answer } = planFunctions(arrives(files), empty, 'create')
    const { '.env': _, ...kept } = hello.files
    expect(write).toEqual([{ ...hello, files: kept }])
    expect(answer).toEqual({
      written: ['hello'],
      unchanged: [],
      skipped: [],
      failed: [],
      waiting: [],
      missing_secrets: ['KEY'],
    })
  })

  it('leave the same one alone, with the file that only it has', () => {
    const { write, answer } = planFunctions(arrives(files), { functions: [hello], secrets: ['KEY'] }, 'create')
    expect(write).toEqual([])
    expect(answer).toMatchObject({ unchanged: ['hello'], missing_secrets: [] })
  })

  it('do not overwrite another one of the same name unless asked', () => {
    const here = { functions: [{ ...hello, files: { ...hello.files, 'index.ts': 'mine' } }], secrets: [] }
    expect(() => planFunctions(arrives(files), here, 'create')).toThrow(BundleConflictError)
    const { write } = planFunctions(arrives(files), here, 'replace')
    expect(write[0].files).toMatchObject({ 'index.ts': 'a', '.env': 'KEY=hush' })
  })

  it('cannot bring a file with passwords, a path that leaves the folder, or one file twice', () => {
    const list = (one: object) => ({ list: [{ slug: 'hello', ...one }], secrets: [], files: { 'functions/hello/index.ts': 'a' } })
    for (const odd of [{ '.env': 'x' }, { '../../escape.ts': 'x' }, { 'index.ts': 'x' }]) {
      expect(() => planFunctions(list({ files: odd }), empty, 'replace')).toThrow(BundleError)
    }
    expect(() => planFunctions({ ...list({}), list: [{ slug: '../auth' }] }, empty, 'replace')).toThrow(BundleError)
    expect(() => planFunctions({ ...list({}), list: [{ slug: 'hello' }, { slug: 'hello' }] }, empty, 'replace')).toThrow(/twice/)
    expect(() => planFunctions({ ...list({}), secrets: [{ name: 'A', value: 'hush' }] }, empty, 'replace')).toThrow(/names/)
  })

  it('name what they leave out: functions in PHP, and folders that the list does not have', () => {
    const { write, answer } = planFunctions(
      {
        list: [{ slug: 'php', entrypoint: 'index.php' }],
        secrets: [],
        files: { 'functions/php/index.php': '<?php', 'functions/stray/index.ts': 'a' },
      },
      empty,
      'create'
    )
    expect(write).toEqual([])
    expect(answer.skipped.map((one) => one.slug)).toEqual(['php', 'stray'])
  })
})
