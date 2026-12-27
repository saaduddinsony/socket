import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createLoginRole,
  createReader,
  dropLoginRolesOfToken,
  LOGIN_ROLE_TTL_SECONDS,
} from './login-role'

const { executeQuery } = vi.hoisted(() => ({ executeQuery: vi.fn() }))

vi.mock('../read-only-access', () => ({
  assertReadOnlyAccess: vi.fn(async () => {}),
  ReadOnlyAccessError: class extends Error {},
}))
vi.mock('../query', () => ({ executeQuery }))
vi.mock('../metadata', () => ({ getProjectStack: vi.fn(), getSocketProjects: vi.fn() }))

describe('database logins for the CLI', () => {
  beforeEach(() => {
    executeQuery.mockReset()
    executeQuery.mockResolvedValue({ data: [], error: undefined })
  })

  it('creates a login that expires, belongs to postgres and remembers its token', async () => {
    const login = await createLoginRole({ tokenId: 12, readOnly: false })
    // The CLI switches to postgres only for logins with this prefix
    expect(login.role).toMatch(/^cli_login_[a-f0-9]{16}$/)
    expect(login.password).toMatch(/^[a-f0-9]{48}$/)
    expect(login.ttl_seconds).toBe(LOGIN_ROLE_TTL_SECONDS)

    const { query } = executeQuery.mock.calls[0][0]
    expect(query).toContain(`CREATE ROLE ${login.role} LOGIN PASSWORD '${login.password}'`)
    expect(query).toMatch(/VALID UNTIL '\d{4}-\d\d-\d\dT[\d:.]+Z'/)
    expect(query).toContain('IN ROLE postgres')
    expect(query).toContain(`COMMENT ON ROLE ${login.role} IS 'socket access token 12'`)
    // Expired logins of earlier runs are removed on the way
    expect(query).toContain('r.rolvaliduntil < now()')
  })

  it('creates a read-only login that is not a member of postgres', async () => {
    const login = await createLoginRole({ tokenId: 12, readOnly: true })
    const { query } = executeQuery.mock.calls[0][0]
    expect(query).toContain('IN ROLE pg_read_all_data')
    expect(query).not.toContain('IN ROLE postgres')
    expect(query).toContain(`ALTER ROLE ${login.role} SET default_transaction_read_only = on`)
    expect(query).toContain(`ALTER ROLE ${login.role} SET session_preload_libraries = 'plpgsql'`)
  })

  it('leaves a login that may write as it was', async () => {
    await createLoginRole({ tokenId: 12, readOnly: false })
    expect(executeQuery.mock.calls[0][0].query).not.toContain('ALTER ROLE')
  })

  it.each([
    [{ token: 12 }, 'socket access token 12'],
    [{ app: '7' }, 'socket app 7'],
    ['key' as const, 'socket key'],
  ])('creates a login for SQL that only reads, for %o', async (caller, marker) => {
    const login = await createReader(caller)
    const { query } = executeQuery.mock.calls[0][0]
    expect(query).toContain(
      `CREATE ROLE ${login.role} LOGIN BYPASSRLS PASSWORD '${login.password}'`
    )
    expect(query).toMatch(/VALID UNTIL '\d{4}-\d\d-\d\dT[\d:.]+Z'/)
    expect(query).toContain(`ALTER ROLE ${login.role} SET default_transaction_read_only = on`)
    expect(query).toContain(`ALTER ROLE ${login.role} SET session_preload_libraries = 'plpgsql'`)
    expect(query).toContain(`COMMENT ON ROLE ${login.role} IS '${marker}'`)
  })

  it('removes only temporary logins when a token is deleted', async () => {
    await dropLoginRolesOfToken(12)
    const { query } = executeQuery.mock.calls[0][0]
    expect(query).toContain("r.rolname LIKE 'cli\\_login\\_%'")
    expect(query).toContain("= 'socket access token 12'")
    expect(query).toContain('pg_terminate_backend')
  })

  it('says so when the database refuses', async () => {
    executeQuery.mockResolvedValue({ data: undefined, error: new Error('permission denied') })
    await expect(createLoginRole({ tokenId: 1, readOnly: false })).rejects.toThrow(
      'permission denied'
    )
  })
})
