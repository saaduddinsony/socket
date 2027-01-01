import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Back the server_keys table in memory so ensureServerKeys sets up a real, protected key (the same
// pattern server-keys.test.ts uses). Without a real key, signatures are no-ops and every row would
// read as genuine, which would hide exactly the "changed" cases these tests check.
const executeQuery = vi.fn()
vi.mock('./query', () => ({ executeQuery: (options: unknown) => executeQuery(options) }))
vi.mock('./metadata', () => ({ ensureMetadataSchema: vi.fn(async () => {}) }))

import { signAccessToken, signTokenMaker, tokenMakerOf } from './access-tokens'
import {
  currentDatabaseMark,
  ensureServerKeys,
  forgetServerKeysForTests,
  markRecordsProtected,
  recordIsGenuine,
  recordsAreProtected,
  timeField,
} from './server-keys'
import { SERVER_LOGIN_ID } from './team/roles'

let dir: string
let table: { id: string; sealed_key: string }[]

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-maker-'))
  table = []
  vi.stubEnv('SOCKET_BACKUP_DIR', dir)
  vi.stubEnv('PG_META_CRYPTO_KEY', 'an-env-key-of-more-than-16-characters')
  vi.stubEnv('SOCKET_ENCRYPTION_KEY', '')
  vi.stubEnv('AUTH_JWT_SECRET', 'a-jwt-secret-with-at-least-32-characters')
  executeQuery.mockImplementation(async ({ query, parameters = [] }: any) => {
    if (/SELECT id, sealed_key/.test(query)) return { data: [...table] }
    if (/INSERT INTO _socket_metadata\.server_keys/.test(query)) {
      table = table.filter((row) => row.id !== parameters[0])
      table.push({ id: parameters[0], sealed_key: parameters[1] })
      return { data: [] }
    }
    return { data: [] }
  })
  forgetServerKeysForTests()
  await ensureServerKeys()
  // Turn protection on, as a server with keys runs: a missing or wrong signature is then rejected.
  markRecordsProtected(currentDatabaseMark())
})
afterEach(() => {
  vi.unstubAllEnvs()
  forgetServerKeysForTests()
  fs.rmSync(dir, { recursive: true, force: true })
})

it('the test key is set up so records are protected', () => {
  expect(recordsAreProtected()).toBe(true)
})

const token = (over: Record<string, unknown> = {}) => ({
  id: 7,
  token_hash: 'a'.repeat(64),
  scope: 'limited' as string | null,
  project_refs: null as string[] | null,
  permissions: ['projects_read', 'database_read'] as string[] | null,
  expires_at: null as string | null,
  ...over,
})

describe('token maker', () => {
  it('reads back the maker of a token it signed', () => {
    const t = token()
    const maker_signature = signTokenMaker(t, 'u-alice', 'alice@acme.com')
    const result = tokenMakerOf({ ...t, created_by: 'u-alice', created_by_email: 'alice@acme.com', maker_signature })
    expect(result).toEqual({ state: 'known', id: 'u-alice', email: 'alice@acme.com', sharedLogin: false })
  })

  it('marks the shared server login as a maker too', () => {
    const t = token()
    const maker_signature = signTokenMaker(t, SERVER_LOGIN_ID, null)
    const result = tokenMakerOf({ ...t, created_by: SERVER_LOGIN_ID, created_by_email: null, maker_signature })
    expect(result).toMatchObject({ state: 'known', id: SERVER_LOGIN_ID, sharedLogin: true })
  })

  it('says unknown for a token with no recorded maker', () => {
    expect(tokenMakerOf({ ...token(), created_by: null, created_by_email: null, maker_signature: null })).toEqual({
      state: 'unknown',
    })
  })

  it('says changed when a maker is recorded but its signature is missing', () => {
    expect(tokenMakerOf({ ...token(), created_by: 'u-alice', maker_signature: null })).toEqual({ state: 'changed' })
  })

  it("says changed when a maker line is lifted onto a DIFFERENT token's id", () => {
    const maker_signature = signTokenMaker(token({ id: 7 }), 'u-alice', null)
    // Same maker, same rights, different id — the lifted line must not read as genuine.
    const onAnother = tokenMakerOf({ ...token({ id: 8 }), created_by: 'u-alice', maker_signature })
    expect(onAnother).toEqual({ state: 'changed' })
  })

  it('says changed when the token rights were altered after the maker was signed', () => {
    const maker_signature = signTokenMaker(token({ permissions: ['projects_read'] }), 'u-alice', null)
    const widened = tokenMakerOf({
      ...token({ permissions: ['projects_read', 'database_write', 'api_keys_read'] }),
      created_by: 'u-alice',
      maker_signature,
    })
    expect(widened).toEqual({ state: 'changed' })
  })

  it('says changed when the maker id in the row was swapped', () => {
    const maker_signature = signTokenMaker(token(), 'u-alice', null)
    expect(tokenMakerOf({ ...token(), created_by: 'u-mallory', maker_signature })).toEqual({ state: 'changed' })
  })

  it('says changed when the recorded email was altered after the maker was signed', () => {
    const maker_signature = signTokenMaker(token(), 'u-alice', 'alice@acme.com')
    // The address the owner reads is inside the signature, so swapping it fails the check.
    expect(
      tokenMakerOf({ ...token(), created_by: 'u-alice', created_by_email: 'evil@example.com', maker_signature })
    ).toEqual({ state: 'changed' })
  })

  // Backward compatibility: the maker is a SECOND signature; the token's own signature — the one an
  // older Socket checks — is computed over the same fields as before and is untouched by the maker.
  it("a token made now passes an older Socket's check (0.30.0 signed fields)", () => {
    const t = token({ expires_at: null })
    const signature = signAccessToken(t)
    // Exactly what 0.30.0 verifies: purpose 'access-token' over hash, scope, refs, permissions, expiry.
    const legacyFields = [t.token_hash, t.scope ?? null, t.project_refs ?? null, t.permissions ?? null, timeField(t.expires_at)]
    expect(recordIsGenuine(signature, 'access-token', legacyFields)).toBe(true)
    // Recording a maker cannot change that signature (signAccessToken never sees the maker).
    expect(signAccessToken(t)).toBe(signature)
  })
})
