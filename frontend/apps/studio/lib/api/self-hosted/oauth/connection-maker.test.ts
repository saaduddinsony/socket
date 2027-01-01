import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Back the server_keys table in memory so ensureServerKeys sets up a real, protected key; without
// one, signatures are no-ops and every row reads as genuine, hiding the "changed" cases.
const executeQuery = vi.fn()
vi.mock('../query', () => ({ executeQuery: (options: unknown) => executeQuery(options) }))
vi.mock('../metadata', () => ({
  ensureMetadataSchema: vi.fn(async () => {}),
  databaseMark: vi.fn(),
  publicIdOfProjectRef: vi.fn(),
}))

import { connectionMakerOf, signConnectionMaker } from './store'
import {
  currentDatabaseMark,
  ensureServerKeys,
  forgetServerKeysForTests,
  markRecordsProtected,
} from '../server-keys'
import { SERVER_LOGIN_ID } from '../team/roles'

let dir: string
let table: { id: string; sealed_key: string }[]

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'connection-maker-'))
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
  markRecordsProtected(currentDatabaseMark())
})
afterEach(() => {
  vi.unstubAllEnvs()
  forgetServerKeysForTests()
  fs.rmSync(dir, { recursive: true, force: true })
})

const conn = (over: Record<string, unknown> = {}) => ({
  id: 12,
  client_id: 'app-xyz',
  project_ref: 'proj_abc',
  scopes: ['read'] as string[],
  ...over,
})

describe('connection maker', () => {
  it('reads back who connected an app', () => {
    const c = conn()
    const maker_signature = signConnectionMaker(c, 'u-alice', 'alice@acme.com')
    expect(connectionMakerOf({ ...c, created_by: 'u-alice', created_by_email: 'alice@acme.com', maker_signature })).toEqual(
      { state: 'known', id: 'u-alice', email: 'alice@acme.com', sharedLogin: false }
    )
  })

  it('marks the shared server login', () => {
    const c = conn()
    const maker_signature = signConnectionMaker(c, SERVER_LOGIN_ID, null)
    expect(connectionMakerOf({ ...c, created_by: SERVER_LOGIN_ID, created_by_email: null, maker_signature })).toMatchObject(
      { state: 'known', sharedLogin: true }
    )
  })

  it('unknown when nothing was recorded', () => {
    expect(connectionMakerOf({ ...conn(), created_by: null, created_by_email: null, maker_signature: null })).toEqual({
      state: 'unknown',
    })
  })

  it('changed when the maker signature is missing but a maker is named', () => {
    expect(connectionMakerOf({ ...conn(), created_by: 'u-alice', maker_signature: null })).toEqual({ state: 'changed' })
  })

  it("changed when a maker line is lifted onto a different connection's id", () => {
    const maker_signature = signConnectionMaker(conn({ id: 12 }), 'u-alice', null)
    expect(connectionMakerOf({ ...conn({ id: 13 }), created_by: 'u-alice', maker_signature })).toEqual({ state: 'changed' })
  })

  it('changed when the scopes were widened after the maker was signed', () => {
    const maker_signature = signConnectionMaker(conn({ scopes: ['read'] }), 'u-alice', null)
    expect(
      connectionMakerOf({ ...conn({ scopes: ['read', 'write'] }), created_by: 'u-alice', maker_signature })
    ).toEqual({ state: 'changed' })
  })

  it('changed when the maker id in the row was swapped', () => {
    const maker_signature = signConnectionMaker(conn(), 'u-alice', null)
    expect(connectionMakerOf({ ...conn(), created_by: 'u-mallory', maker_signature })).toEqual({ state: 'changed' })
  })

  it('changed when the recorded email was altered after the maker was signed', () => {
    const maker_signature = signConnectionMaker(conn(), 'u-alice', 'alice@acme.com')
    expect(
      connectionMakerOf({ ...conn(), created_by: 'u-alice', created_by_email: 'evil@example.com', maker_signature })
    ).toEqual({ state: 'changed' })
  })
})
