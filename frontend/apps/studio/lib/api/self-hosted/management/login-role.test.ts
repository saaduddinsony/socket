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

/** The query of the statement batch that holds the CREATE ROLE for a login (not the group refresh). */
const createRoleQuery = (role: string): string => {
  const call = executeQuery.mock.calls.find(([opts]) => opts.query.includes(`CREATE ROLE ${role} `))
  if (!call) throw new Error('no CREATE ROLE call recorded')
  return call[0].query
}
/** The query that ensures + refreshes the read group, run before a read-only login is made. */
const ensureGroupQuery = (): string | undefined =>
  executeQuery.mock.calls.find(([opts]) =>
    opts.query.includes('CREATE ROLE supabase_read_only_user')
  )?.[0]?.query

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

    const query = createRoleQuery(login.role)
    expect(query).toContain(`CREATE ROLE ${login.role} LOGIN PASSWORD '${login.password}'`)
    expect(query).toMatch(/VALID UNTIL '\d{4}-\d\d-\d\dT[\d:.]+Z'/)
    expect(query).toContain('IN ROLE postgres')
    expect(query).toContain(`COMMENT ON ROLE ${login.role} IS 'socket access token 12'`)
    // Expired logins of earlier runs are removed on the way
    expect(query).toContain('r.rolvaliduntil < now()')
    // A login that may write does not touch the read group
    expect(ensureGroupQuery()).toBeUndefined()
  })

  it('makes a read-only login a member of the read group, not of postgres or pg_read_all_data', async () => {
    const login = await createLoginRole({ tokenId: 12, readOnly: true })
    const query = createRoleQuery(login.role)
    expect(query).toContain('IN ROLE supabase_read_only_user')
    expect(query).not.toContain('IN ROLE postgres')
    expect(query).not.toContain('IN ROLE pg_read_all_data')
    // The batch refuses to make the login if the group could still read broadly
    expect(query).toContain('refusing to create a login')
    // ...or if the group can actually read a closed table or column, whatever the grant's source
    expect(query).toContain('has_table_privilege')
    expect(query).toContain('has_column_privilege')
    expect(query).toContain('can read closed')
    // Bare USAGE on a closed schema does not block (an extension can give PUBLIC that): the
    // schema-USAGE branch is gone, and the harmless base-image schemas are excluded by name
    expect(query).toContain('_timescaledb_internal')
    expect(query).not.toContain("'schema ' || n.nspname")
    expect(query).toContain(`ALTER ROLE ${login.role} SET default_transaction_read_only = on`)
    expect(query).toContain(`ALTER ROLE ${login.role} SET session_preload_libraries = 'plpgsql'`)
    // The group is ensured + refreshed before the login is made
    const ensure = ensureGroupQuery()
    expect(ensure).toBeDefined()
    expect(ensure).toContain('pg_try_advisory_xact_lock')
    // net/cron are given by name to the other roles, but not to Socket's own Copilot reader
    expect(ensure).toContain("rolname <> 'socket_copilot_reader'")
  })

  it('revokes views over closed data in the refresh and refuses the login if one stays readable', async () => {
    const login = await createLoginRole({ tokenId: 12, readOnly: true })
    const ensure = ensureGroupQuery()
    expect(ensure).toBeDefined()
    // the refresh computes the tainted set and revokes every such view the group can still read
    expect(ensure).toContain('socket_tainted(oid) AS')
    expect(ensure).toContain('REVOKE ALL ON %s FROM supabase_read_only_user')
    // the guard (in the CREATE ROLE batch) refuses the login when a tainted view is still readable
    const guard = createRoleQuery(login.role)
    expect(guard).toContain('socket_tainted(oid) AS')
    expect(guard).toContain('can read closed data through view')
  })

  it('mirrors PUBLIC exactly on net and cron instead of granting every role all of it', async () => {
    await createLoginRole({ tokenId: 12, readOnly: true })
    const ensure = ensureGroupQuery()!
    // PUBLIC's own privileges are mirrored (read through acldefault so a NULL acl is seen), then revoked
    expect(ensure).toContain('acldefault(\'n\'::"char"')
    expect(ensure).toContain('acldefault(\'f\'::"char"')
    expect(ensure).toContain('ON ROUTINE')
    expect(ensure).toContain('REVOKE ALL ON SCHEMA net FROM PUBLIC')
    expect(ensure).toContain('REVOKE ALL ON SCHEMA cron FROM PUBLIC')
    // not the old blanket grant that handed every role more than PUBLIC held (e.g. cron schema USAGE)
    expect(ensure).not.toContain('GRANT ALL ON ALL TABLES IN SCHEMA net')
    expect(ensure).not.toContain('GRANT USAGE ON SCHEMA cron TO')
  })

  it('leaves the AI service\'s logins out of the group of senders, and nothing that only looks alike', async () => {
    await createLoginRole({ tokenId: 12, readOnly: true })
    const left = ensureGroupQuery()!.match(/rolname !~ '(\^powabase_agent_[^']+)'/)![1]
    const isLeftOut = (role: string) => new RegExp(left).test(role)
    expect(isLeftOut('powabase_agent_0123456789abcdef0123456789abcdef')).toBe(true)
    expect(isLeftOut('powabase_agent_user')).toBe(true)
    expect(isLeftOut('powabase_agent_users')).toBe(false)
    expect(isLeftOut('powabase_agent_reports')).toBe(false)
    expect(isLeftOut('my_powabase_agent_user')).toBe(false)
  })

  it('leaves a login that may write as it was', async () => {
    const login = await createLoginRole({ tokenId: 12, readOnly: false })
    expect(createRoleQuery(login.role)).not.toContain('ALTER ROLE')
  })

  it.each([
    [{ token: 12 }, 'socket access token 12'],
    [{ app: '7' }, 'socket app 7'],
    ['key' as const, 'socket key'],
    ['notebook' as const, 'socket notebook'],
  ])('creates a reader login, a member of the read group, for %o', async (caller, marker) => {
    const login = await createReader(caller)
    const query = createRoleQuery(login.role)
    expect(query).toContain(`CREATE ROLE ${login.role} LOGIN BYPASSRLS PASSWORD '${login.password}'`)
    expect(query).toContain('IN ROLE supabase_read_only_user')
    expect(query).toMatch(/VALID UNTIL '\d{4}-\d\d-\d\dT[\d:.]+Z'/)
    expect(query).toContain(`ALTER ROLE ${login.role} SET default_transaction_read_only = on`)
    expect(query).toContain(`ALTER ROLE ${login.role} SET session_preload_libraries = 'plpgsql'`)
    expect(query).toContain(`COMMENT ON ROLE ${login.role} IS '${marker}'`)
    expect(ensureGroupQuery()).toBeDefined()
  })

  it('refreshes once and retries when the guard first refuses, then succeeds', async () => {
    let createTries = 0
    executeQuery.mockImplementation(async ({ query }: { query: string }) => {
      if (query.includes('CREATE ROLE cli_login_')) {
        createTries += 1
        if (createTries === 1) {
          return {
            data: undefined,
            error: new Error('read-only group can read closed auth.refresh_tokens; refusing to create a login'),
          }
        }
      }
      return { data: [], error: undefined }
    })
    const login = await createLoginRole({ tokenId: 5, readOnly: true })
    expect(login.role).toMatch(/^cli_login_/)
    // The CREATE batch ran twice (refused, then retried)
    expect(createTries).toBe(2)
    // A full refresh (wait = true) ran between the two tries
    const refreshes = executeQuery.mock.calls.filter(([opts]) =>
      opts.query.includes('CREATE ROLE supabase_read_only_user')
    )
    expect(refreshes.length).toBeGreaterThanOrEqual(2)
  })

  it('gives up (no login) when the guard refuses a second time', async () => {
    executeQuery.mockImplementation(async ({ query }: { query: string }) => {
      if (query.includes('CREATE ROLE cli_login_')) {
        return {
          data: undefined,
          error: new Error('read-only group can read closed auth.refresh_tokens; refusing to create a login'),
        }
      }
      return { data: [], error: undefined }
    })
    await expect(createLoginRole({ tokenId: 6, readOnly: true })).rejects.toThrow(
      'refusing to create a login'
    )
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
