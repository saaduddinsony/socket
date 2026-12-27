import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../query', () => ({ executeQuery: vi.fn(async () => ({ data: [] })) }))
vi.mock('../metadata', () => ({ ensureMetadataSchema: vi.fn(async () => {}) }))

import {
  currentDatabaseMark,
  ensureServerKeys,
  forgetServerKeysForTests,
  isRestoredDatabase,
  markRecordsProtected,
  recordsAreProtected,
  retireRecords,
} from '../server-keys'
import { buildDirectory, callerOf, roleIn } from './directory'
import { isRestoredServerLogin, signAccount, signMember, signProjectPlace } from './records'
import { ROLE, SERVER_LOGIN_ID } from './roles'

let dir: string

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'team-records-'))
  vi.stubEnv('SOCKET_BACKUP_DIR', dir)
  vi.stubEnv('PG_META_CRYPTO_KEY', 'an-env-key-of-more-than-16-characters')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  forgetServerKeysForTests()
  await ensureServerKeys()
})

afterEach(() => {
  forgetServerKeysForTests()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

const account = (id: string, changes = {}) => {
  const row = {
    id,
    email: `${id}@example.com`,
    username: null,
    first_name: id,
    last_name: '',
    is_server_login: false,
    password_hash: `hash of ${id}`,
    totp_secret: null as string | null,
    totp_enabled_at: null as string | null,
    sessions_valid_from_ms: 1000,
    ...changes,
  }
  return { ...row, signature: signAccount(row) }
}
const member = (id: string, organization: number, role: number) => ({
  user_id: id,
  organization_id: organization,
  role_id: role,
  signature: signMember({ gotrue_id: id, organization_id: organization, role_id: role }),
})
const project = (ref: string, organization: number, slug: string | null = null) => {
  const row = { ref, organization_id: organization, slug, previous_slugs: [], own_stack: true }
  return { ...row, organization_signature: signProjectPlace(row) }
}
const organizations = [
  { id: 1, slug: 'home' },
  { id: 2, slug: 'client' },
]
const read = (rows: Partial<Parameters<typeof buildDirectory>[0]>) =>
  buildDirectory({ users: [], members: [], organizations, projects: [], branches: [], ...rows })

describe('rows about people, once all of them are signed', () => {
  beforeEach(() => markRecordsProtected(currentDatabaseMark()))

  it('believes what this server wrote', () => {
    const directory = read({
      users: [account('ann')],
      members: [member('ann', 2, ROLE.DEVELOPER)],
      projects: [project('abc', 2, 'shop')],
    })
    expect(roleIn(callerOf(directory, 'ann')!, 2)).toBe(ROLE.DEVELOPER)
    expect(directory.organizationByProject.get('shop')).toBe(2)
  })

  it('gives nobody a role that was changed or added in the database', () => {
    const directory = read({
      users: [account('ann'), account('bob')],
      members: [
        { ...member('ann', 2, ROLE.READ_ONLY), role_id: ROLE.OWNER },
        { ...member('ann', 2, ROLE.OWNER), organization_id: 1 },
        { user_id: 'bob', organization_id: 1, role_id: ROLE.OWNER, signature: null },
        { ...member('ann', 1, ROLE.OWNER), user_id: 'bob' },
      ],
    })
    expect(callerOf(directory, 'ann')!.roles.size).toBe(0)
    expect(callerOf(directory, 'bob')!.roles.size).toBe(0)
  })

  it.each([
    ['another password', { password_hash: 'hash of eve' }],
    ['another address', { email: 'eve@example.com' }],
    ['no second step', { totp_enabled_at: null }],
    ['older sessions', { sessions_valid_from_ms: 0 }],
  ])('does not know a login with %s', (_what, change) => {
    const row = account('ann', { totp_secret: 'sealed', totp_enabled_at: '2026-12-27T00:00:00Z' })
    expect(read({ users: [row] }).users.has('ann')).toBe(true)
    expect(read({ users: [{ ...row, ...change }] }).users.has('ann')).toBe(false)
  })

  it('knows the server login by its id, not by a mark in the table', () => {
    const directory = read({
      users: [account('eve', { is_server_login: true }), account(SERVER_LOGIN_ID)],
    })
    expect(directory.users.get('eve')!.isServerLogin).toBe(false)
    expect(directory.users.get(SERVER_LOGIN_ID)!.isServerLogin).toBe(true)
  })

  it('leaves a project where Socket put it', () => {
    const directory = read({
      projects: [
        { ...project('abc', 2), organization_id: 1 },
        // The name of a project of somebody else
        { ...project('def', 1), slug: 'shop' },
      ],
    })
    expect(directory.organizationByProject.has('abc')).toBe(false)
    expect(directory.organizationByProject.has('shop')).toBe(false)
    expect(directory.organizationByProject.get('default')).toBe(1)
  })

  it('does not take back a row that was ended, but takes a new one with the same content', () => {
    const before = member('ann', 1, ROLE.OWNER)
    retireRecords([before.signature])
    const users = [account('ann')]
    expect(callerOf(read({ users, members: [before] }), 'ann')!.roles.size).toBe(0)
    // Also after a restart
    forgetServerKeysForTests()
    expect(callerOf(read({ users, members: [before] }), 'ann')!.roles.size).toBe(0)
    const again = member('ann', 1, ROLE.OWNER)
    expect(callerOf(read({ users, members: [again] }), 'ann')!.roles.get(1)).toBe(ROLE.OWNER)
  })
})

describe('rows about people of an older version', () => {
  it('count until they are signed, also when everything older is protected already', () => {
    const file = path.join(dir, 'server-keys.json')
    const keys = JSON.parse(fs.readFileSync(file, 'utf8'))
    // What 0.12.1 leaves behind: protected, with no level
    fs.writeFileSync(file, JSON.stringify({ ...keys, protected: currentDatabaseMark() }))
    forgetServerKeysForTests()
    expect(recordsAreProtected()).toBe(true)
    expect(recordsAreProtected(2)).toBe(false)
    const row = { ...account('ann'), signature: null }
    expect(read({ users: [row] }).users.has('ann')).toBe(true)

    markRecordsProtected(currentDatabaseMark())
    expect(read({ users: [row] }).users.has('ann')).toBe(false)
  })
})

describe('after a restore that brings a login back as it was before a change', () => {
  beforeEach(() => markRecordsProtected(currentDatabaseMark()))

  it("knows the server's own login again, so that somebody can still sign in", () => {
    const server = account(SERVER_LOGIN_ID)
    expect(isRestoredServerLogin(server)).toBe(false)
    retireRecords([server.signature])
    expect(read({ users: [server] }).users.size).toBe(0)
    expect(isRestoredServerLogin(server)).toBe(true)
  })

  it('does not take a changed row for it, and leaves other people out', () => {
    const server = account(SERVER_LOGIN_ID, { totp_enabled_at: '2027-01-01' })
    const ada = account('ada')
    retireRecords([server.signature, ada.signature])
    expect(isRestoredServerLogin(server)).toBe(true)
    expect(isRestoredServerLogin({ ...server, totp_enabled_at: null })).toBe(false)
    expect(isRestoredServerLogin({ ...server, signature: null })).toBe(false)
    expect(isRestoredServerLogin(ada)).toBe(false)
  })

  it('knows it when the key it was signed with is lost, unless a code was asked for', async () => {
    const server = account(SERVER_LOGIN_ID)
    const withTwoStep = account(SERVER_LOGIN_ID, { totp_enabled_at: '2027-01-01' })
    const ada = account('ada')
    fs.rmSync(path.join(dir, 'server-keys.json'))
    forgetServerKeysForTests()
    await ensureServerKeys()
    expect(isRestoredServerLogin(server)).toBe(true)
    expect(isRestoredServerLogin(withTwoStep)).toBe(false)
    expect(isRestoredServerLogin(ada)).toBe(false)
  })

  it('tells a restored database from one that never was', () => {
    expect(isRestoredDatabase(currentDatabaseMark())).toBe(false)
    fs.writeFileSync(path.join(dir, 'database-replaced'), '')
    expect(isRestoredDatabase(currentDatabaseMark())).toBe(true)
  })
})
