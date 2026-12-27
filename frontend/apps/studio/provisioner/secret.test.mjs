import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ownSecret, provisionerToken } from './secret.mjs'

describe("the helper's own secret", () => {
  const folder = () => mkdtempSync(join(tmpdir(), 'socket-helper-'))

  it('is random, written once and kept across starts', () => {
    const file = join(folder(), 'nested', 'token')
    const first = ownSecret(file)
    expect(first).toMatch(/^[0-9a-f]{64}$/)
    expect(readFileSync(file, 'utf8').trim()).toBe(first)
    expect(ownSecret(file)).toBe(first)
    expect(ownSecret(join(folder(), 'token'))).not.toBe(first)
  })

  it('can be read by Studio, which runs as another user', () => {
    const file = join(folder(), 'token')
    ownSecret(file)
    expect(statSync(file).mode & 0o444).toBe(0o444)
    expect(statSync(file).mode & 0o222).toBe(0)
  })

  it('replaces a file that does not hold a secret', () => {
    const file = join(folder(), 'token')
    writeFileSync(file, 'not a secret')
    expect(ownSecret(file)).toMatch(/^[0-9a-f]{64}$/)
  })

  it('has nothing to do with the JWT secret', () => {
    const file = join(folder(), 'token')
    expect(ownSecret(file)).not.toBe(provisionerToken('secret'))
  })
})
