import { beforeEach, describe, expect, it, vi } from 'vitest'

import { MAX_FAILED_ATTEMPTS, resetLoginGuard } from './login-guard'
import { resolveMcpAccess } from './mcp-access'

const mocks = vi.hoisted(() => ({
  verifyAccessToken: vi.fn(),
  getSocketProjectByRef: vi.fn(),
}))

vi.mock('./access-tokens', async (original) => ({
  ...(await original<typeof import('./access-tokens')>()),
  verifyAccessToken: mocks.verifyAccessToken,
}))
vi.mock('./metadata', () => ({
  getSocketProjectByRef: mocks.getSocketProjectByRef,
  resolveProjectRef: vi.fn(async (id: string) => (id === 'shop-eu' ? SHOP_REF : id)),
  getProjectStack: vi.fn(async (ref: string) => ({ ref, serviceKey: `service-of-${ref}` })),
  ProjectRemovedError: class ProjectRemovedError extends Error {},
}))

const SHOP_REF = vi.hoisted(() => 'ripfktagiynlyjvlcmlq')
const SHOP = SHOP_REF
const bearer = (key: string) => ({ authorization: `Bearer ${key}` })
const token = bearer(`sbp_${'a'.repeat(40)}`)
const grant = (permissions: string[], projectRefs: string[] | null = null) => ({
  id: 1,
  name: 't',
  projectRefs,
  permissions,
})
const READ = ['projects_read', 'database_read']

describe('who may use the MCP server', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.unstubAllEnvs()
    resetLoginGuard()
    mocks.verifyAccessToken.mockResolvedValue(null)
    mocks.getSocketProjectByRef.mockImplementation(async (ref: string) =>
      ref === 'default'
        ? { ref, status: 'ACTIVE_HEALTHY' }
        : ref === SHOP
          ? {
              ref,
              status: 'ACTIVE_HEALTHY',
              stack_kind: 'stack',
              db_password: 'p',
              jwt_secret: 's',
              anon_key: 'a',
              service_role_key: 'k',
            }
          : null
    )
  })

  it('refuses a caller without a key before looking anything up', async () => {
    expect(await resolveMcpAccess({ headers: {} })).toMatchObject({ ok: false, status: 401 })
    expect(mocks.getSocketProjectByRef).not.toHaveBeenCalled()
  })

  it('refuses a wrong key the same way for a project that exists and one that does not', async () => {
    const real = await resolveMcpAccess({ headers: bearer('wrong'), projectRef: SHOP })
    const none = await resolveMcpAccess({ headers: bearer('wrong'), projectRef: 'nope' })
    expect(real).toMatchObject({ ok: false, status: 401 })
    expect(none).toEqual(real)
  })

  it('is read only unless the caller asks to write', async () => {
    mocks.verifyAccessToken.mockResolvedValue(grant([...READ, 'database_write']))
    expect(await resolveMcpAccess({ headers: token })).toMatchObject({
      ok: true,
      ref: 'default',
      readOnly: true,
    })
    expect(await resolveMcpAccess({ headers: token, readOnly: true })).toMatchObject({
      readOnly: true,
    })
    expect(await resolveMcpAccess({ headers: token, readOnly: false })).toMatchObject({
      ok: true,
      readOnly: false,
    })
  })

  it('never lets a read-only token write', async () => {
    mocks.verifyAccessToken.mockResolvedValue(grant(READ))
    expect(await resolveMcpAccess({ headers: token, readOnly: false })).toMatchObject({
      ok: false,
      status: 403,
    })
    expect(await resolveMcpAccess({ headers: token })).toMatchObject({ ok: true, readOnly: true })
  })

  it('keeps a token inside its projects', async () => {
    mocks.verifyAccessToken.mockResolvedValue(grant(READ, [SHOP]))
    expect(await resolveMcpAccess({ headers: token, projectRef: SHOP })).toMatchObject({
      ok: true,
      ref: SHOP,
      stack: { ref: SHOP },
    })
    // The first project is not in the token: as if it did not exist
    expect(await resolveMcpAccess({ headers: token })).toMatchObject({ ok: false, status: 404 })
    expect(await resolveMcpAccess({ headers: token, projectRef: 'nope' })).toMatchObject({
      ok: false,
      status: 404,
    })
  })

  it('refuses a token that may not read the database', async () => {
    mocks.verifyAccessToken.mockResolvedValue(grant(['projects_read']))
    expect(await resolveMcpAccess({ headers: token })).toMatchObject({ ok: false, status: 403 })
  })

  it('takes the service key of the project in the address, and no other project', async () => {
    const own = await resolveMcpAccess({
      headers: bearer(`service-of-${SHOP}`),
      projectRef: SHOP,
      readOnly: false,
    })
    expect(own).toMatchObject({ ok: true, ref: SHOP, readOnly: false })
    expect(await resolveMcpAccess({ headers: { apikey: 'service-of-default' } })).toMatchObject({
      ok: true,
      readOnly: true,
    })
    expect(
      await resolveMcpAccess({ headers: bearer('service-of-default'), projectRef: SHOP })
    ).toMatchObject({ ok: false, status: 401 })
  })

  it('takes the dashboard login', async () => {
    vi.stubEnv('DASHBOARD_USERNAME', 'admin')
    vi.stubEnv('DASHBOARD_PASSWORD', 'secret')
    const basic = { authorization: `Basic ${Buffer.from('admin:secret').toString('base64')}` }
    expect(await resolveMcpAccess({ headers: basic, readOnly: false })).toMatchObject({
      ok: true,
      readOnly: false,
    })
    const wrong = { authorization: `Basic ${Buffer.from('admin:nope').toString('base64')}` }
    expect(await resolveMcpAccess({ headers: wrong })).toMatchObject({ ok: false, status: 401 })
  })

  it('finds a project by the ID people see', async () => {
    mocks.verifyAccessToken.mockResolvedValue(grant(READ, [SHOP]))
    expect(await resolveMcpAccess({ headers: token, projectRef: 'shop-eu' })).toMatchObject({
      ok: true,
      ref: SHOP,
    })
  })

  it('counts wrong dashboard logins and then stops checking them', async () => {
    vi.stubEnv('DASHBOARD_USERNAME', 'admin')
    vi.stubEnv('DASHBOARD_PASSWORD', 'secret')
    const from = { 'x-forwarded-for': '203.0.113.9', apikey: 'service-of-default' }
    const wrong = {
      ...from,
      authorization: `Basic ${Buffer.from('admin:nope').toString('base64')}`,
    }
    for (let attempt = 0; attempt < MAX_FAILED_ATTEMPTS; attempt++) {
      // The service key beside a wrong login does not get the request in
      expect(await resolveMcpAccess({ headers: wrong })).toMatchObject({ ok: false, status: 401 })
    }
    const right = {
      ...from,
      authorization: `Basic ${Buffer.from('admin:secret').toString('base64')}`,
    }
    expect(await resolveMcpAccess({ headers: right })).toMatchObject({ ok: false, status: 401 })
  })

  it('does not work on a paused project or one without a database of its own', async () => {
    mocks.verifyAccessToken.mockResolvedValue(grant(READ))
    mocks.getSocketProjectByRef.mockResolvedValue({ ref: 'legacy', status: 'ACTIVE_HEALTHY' })
    expect(await resolveMcpAccess({ headers: token, projectRef: 'legacy' })).toMatchObject({
      ok: false,
      status: 404,
    })
    mocks.getSocketProjectByRef.mockResolvedValue({
      ref: SHOP,
      status: 'INACTIVE',
      stack_kind: 'stack',
      db_password: 'p',
      jwt_secret: 's',
      anon_key: 'a',
      service_role_key: 'k',
    })
    expect(await resolveMcpAccess({ headers: token, projectRef: SHOP })).toMatchObject({
      ok: false,
      status: 503,
    })
  })
})
