import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const executeQuery = vi.fn()
vi.mock('./query', () => ({ executeQuery: (options: unknown) => executeQuery(options) }))

import { signAccessToken, verifyAccessToken } from './access-tokens'
import { openSecret } from './project-settings'
import {
  currentDatabaseMark,
  ensureServerKeys,
  forgetServerKeysForTests,
  jsonField,
  markRecordsProtected,
  readSecret,
  recordIsGenuine,
  recordsAreProtected,
  sealRecord,
  signRecord,
  storeSecret,
} from './server-keys'

vi.mock('./metadata', () => ({ ensureMetadataSchema: vi.fn(async () => {}) }))

let dir: string
let table: { id: string; sealed_key: string }[]

const keyFile = () => JSON.parse(fs.readFileSync(path.join(dir, 'server-keys.json'), 'utf8'))
/** What a restart does, or another server */
const restart = async () => {
  forgetServerKeysForTests()
  await ensureServerKeys()
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'server-keys-'))
  table = []
  vi.stubEnv('SOCKET_BACKUP_DIR', dir)
  vi.stubEnv('PG_META_CRYPTO_KEY', 'an-env-key-of-more-than-16-characters')
  vi.stubEnv('SOCKET_ENCRYPTION_KEY', '')
  vi.stubEnv('AUTH_JWT_SECRET', 'a-jwt-secret-with-at-least-32-characters')
  executeQuery.mockImplementation(async ({ query, parameters = [] }: any) => {
    if (/SELECT id, sealed_key/.test(query)) return { data: [...table] }
    if (/INSERT INTO _socket_metadata.server_keys/.test(query)) {
      table = table.filter((row) => row.id !== parameters[0])
      table.push({ id: parameters[0], sealed_key: parameters[1] })
    }
    return { data: [] }
  })
  await restart()
})

afterEach(() => {
  forgetServerKeysForTests()
  vi.unstubAllEnvs()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('the key of this server', () => {
  it('is kept in a file only Studio reads, and sealed in the database', () => {
    expect(fs.statSync(path.join(dir, 'server-keys.json')).mode & 0o777).toBe(0o600)
    expect(table).toHaveLength(1)
    expect(JSON.stringify(table)).not.toContain(keyFile().keys[0].key)
  })

  it('stays the same through restarts', async () => {
    const sealed = sealRecord('secret', 'a')!
    await restart()
    expect(readSecret(sealed, 'a')).toBe('secret')
    expect(table).toHaveLength(1)
  })

  it('comes back from the database when the folder is lost', async () => {
    const sealed = sealRecord('secret', 'a')!
    fs.rmSync(path.join(dir, 'server-keys.json'))
    await restart()
    expect(readSecret(sealed, 'a')).toBe('secret')
  })

  it('survives a new PG_META_CRYPTO_KEY, because the file has it', async () => {
    const sealed = sealRecord('secret', 'a')!
    vi.stubEnv('PG_META_CRYPTO_KEY', 'another-env-key-of-more-than-16-characters')
    await restart()
    expect(readSecret(sealed, 'a')).toBe('secret')
    fs.rmSync(path.join(dir, 'server-keys.json'))
    await restart()
    expect(readSecret(sealed, 'a')).toBe('secret')
  })

  it('opens a backup on another server with the key from the old .env', async () => {
    const sealed = sealRecord('secret', 'a')!
    fs.rmSync(path.join(dir, 'server-keys.json'))
    vi.stubEnv('PG_META_CRYPTO_KEY', 'the-env-key-of-the-new-server-0000000')
    await restart()
    expect(readSecret(sealed, 'a')).toBeUndefined()
    vi.stubEnv('SOCKET_ENCRYPTION_KEY', 'an-env-key-of-more-than-16-characters')
    await restart()
    expect(readSecret(sealed, 'a')).toBe('secret')
  })

  it('takes over the keys an off-server backup of another server brings', async () => {
    const sealed = sealRecord('secret', 'a')!
    const serverKeys = keyFile().keys
    fs.rmSync(path.join(dir, 'server-keys.json'))
    table = []
    fs.writeFileSync(
      path.join(dir, 'restore.json'),
      JSON.stringify({ at: '2026-01-01', state: 'restored', otherServer: { serverKeys } })
    )
    await restart()
    expect(readSecret(sealed, 'a')).toBe('secret')
  })

  it('is never replaced because its file is damaged', async () => {
    fs.writeFileSync(path.join(dir, 'server-keys.json'), '{')
    forgetServerKeysForTests()
    await expect(ensureServerKeys()).rejects.toThrow()
    expect(fs.readFileSync(path.join(dir, 'server-keys.json'), 'utf8')).toBe('{')
  })

  it('is not sealed with a value the database knows', async () => {
    fs.rmSync(path.join(dir, 'server-keys.json'))
    table = []
    vi.stubEnv('PG_META_CRYPTO_KEY', 'a-jwt-secret-with-at-least-32-characters')
    await restart()
    expect(table).toHaveLength(0)
  })
})

describe('sealed values and signed rows', () => {
  it('open for the row they were made for only', () => {
    const sealed = sealRecord('secret', 'project:a:jwt_secret')!
    expect(readSecret(sealed, 'project:b:jwt_secret')).toBeUndefined()
    expect(readSecret(sealed, 'project:a:anon_key')).toBeUndefined()
    expect(openSecret(sealed, 'project:a:jwt_secret')).toBe('secret')
  })

  it('are required once the records are protected, and not before', () => {
    expect(readSecret('plain', 'a')).toBe('plain')
    expect(recordIsGenuine(null, 'token', [1])).toBe(true)
    markRecordsProtected(currentDatabaseMark())
    expect(recordsAreProtected()).toBe(true)
    expect(readSecret('plain', 'a')).toBeUndefined()
    expect(recordIsGenuine(null, 'token', [1])).toBe(false)
    expect(recordIsGenuine(signRecord('token', [1]), 'token', [1])).toBe(true)
    expect(recordIsGenuine(signRecord('token', [1]), 'token', [2])).toBe(false)
    expect(recordIsGenuine(signRecord('other', [1]), 'token', [1])).toBe(false)
    expect(readSecret(storeSecret('plain', 'a'), 'a')).toBe('plain')
  })

  it('are accepted in the old form again after a restore, until they are sealed again', () => {
    markRecordsProtected(currentDatabaseMark())
    const restore = { at: '2026-01-01T00:00:00Z', state: 'restored' }
    const write = (value: object) =>
      fs.writeFileSync(path.join(dir, 'restore.json'), JSON.stringify(value))
    write(restore)
    currentDatabaseMark()
    expect(recordsAreProtected()).toBe(false)
    markRecordsProtected(currentDatabaseMark())
    // The copy from before the restore was removed: still the same database
    write({ ...restore, state: 'kept' })
    currentDatabaseMark()
    expect(recordsAreProtected()).toBe(true)
    write({ ...restore, state: 'undone', undoneAt: '2026-01-02T00:00:00Z' })
    currentDatabaseMark()
    expect(recordsAreProtected()).toBe(false)
  })

  it('do not depend on the order of keys in a JSON value', () => {
    expect(JSON.stringify(jsonField({ b: 1, a: { d: 1, c: [{ f: 1, e: 2 }] } }))).toBe(
      JSON.stringify(jsonField({ a: { c: [{ e: 2, f: 1 }], d: 1 }, b: 1 }))
    )
  })
})

describe('an access token whose row was changed in the database', () => {
  const token = `sbp_${'a'.repeat(40)}`
  const row = (change = {}) => {
    const hash = require('node:crypto').createHash('sha256').update(token).digest('hex')
    const signed = {
      token_hash: hash,
      scope: 'limited',
      project_refs: ['default'],
      permissions: ['projects_read'],
      expires_at: '2030-01-01T00:00:00.000Z',
    }
    return {
      id: 1,
      name: 'x',
      ...signed,
      expires_at: '2030-01-01 00:00:00+00',
      signature: signAccessToken(signed),
      ...change,
    }
  }
  const verify = (stored: object) => {
    executeQuery.mockResolvedValueOnce({ data: [stored] })
    return verifyAccessToken(token)
  }

  it('is refused', async () => {
    markRecordsProtected(currentDatabaseMark())
    expect((await verify(row()))?.projectRefs).toEqual(['default'])
    expect(await verify(row({ project_refs: null }))).toBeNull()
    expect(await verify(row({ permissions: ['projects_read', 'database_write'] }))).toBeNull()
    expect(await verify(row({ permissions: null, scope: 'all' }))).toBeNull()
    expect(await verify(row({ expires_at: null }))).toBeNull()
    expect(await verify(row({ signature: null }))).toBeNull()
  })
})
