import { createHmac } from 'node:crypto'

import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { proxy } from '../proxy'
import {
  callerHeaderValue,
  createDashboardSession,
  DASHBOARD_SESSION_COOKIE,
  DASHBOARD_SESSION_MAX_AGE_SECONDS,
} from '@/lib/api/self-hosted/dashboard-auth'
import { pendingAuditEntries } from '@/lib/api/self-hosted/team/audit'
import { buildDirectory, setDirectoryForTests } from '@/lib/api/self-hosted/team/directory'
import {
  markSignedOut,
  resetLoginGuard,
  sessionFingerprint,
} from '@/lib/api/self-hosted/login-guard'

vi.mock('@/lib/constants', () => ({ IS_PLATFORM: false }))

const OWNER = '00000000-0000-0000-0000-000000000001'
const ADMINISTRATOR = 'aaaaaaaa-0000-0000-0000-000000000002'
const DEVELOPER = 'dddddddd-0000-0000-0000-000000000003'
const READER = 'eeeeeeee-0000-0000-0000-000000000004'
const OUTSIDER = 'ffffffff-0000-0000-0000-000000000005'

/** One organization with the default project, a second one with its own, and five people. */
const directory = (overrides: { twoStep?: boolean; sessionsValidFromMs?: number } = {}) => {
  const user = (id: string, email: string, isServerLogin = false) => ({
    id,
    email,
    username: null,
    first_name: '',
    last_name: '',
    is_server_login: isServerLogin,
    password_hash: null,
    totp_secret: null,
    totp_enabled_at: isServerLogin && overrides.twoStep ? '2026-01-01T00:00:00Z' : null,
    sessions_valid_from_ms: id === DEVELOPER ? (overrides.sessionsValidFromMs ?? 0) : 0,
  })
  return buildDirectory({
    users: [
      user(OWNER, 'owner@example.com', true),
      user(ADMINISTRATOR, 'administrator@example.com'),
      user(DEVELOPER, 'developer@example.com'),
      user(READER, 'reader@example.com'),
      user(OUTSIDER, 'outsider@example.com'),
    ],
    members: [
      { user_id: OWNER, organization_id: 1, role_id: 1 },
      { user_id: ADMINISTRATOR, organization_id: 1, role_id: 2 },
      { user_id: DEVELOPER, organization_id: 1, role_id: 3 },
      { user_id: READER, organization_id: 1, role_id: 4 },
      { user_id: OUTSIDER, organization_id: 2, role_id: 1 },
    ],
    organizations: [
      { id: 1, slug: 'acme' },
      { id: 2, slug: 'other' },
    ],
    projects: [
      { ref: 'default', organization_id: 1 },
      { ref: 'ownstack', organization_id: 1, own_stack: true },
      { ref: 'otherproject', organization_id: 2, own_stack: true },
    ],
    branches: [{ id: 'branch1', project_ref: 'otherproject' }],
  })
}

const as = (userId: string) => ({
  cookie: `${DASHBOARD_SESSION_COOKIE}=${createDashboardSession(Date.now(), userId)}`,
})
const ask = (method: string, path: string, headers: Record<string, string>) =>
  proxy(new NextRequest(`http://studio${path}`, { method, headers }))

const basic = (value: string) => `Basic ${Buffer.from(value).toString('base64')}`
const send = (path: string, authorization?: string, headers: Record<string, string> = {}) =>
  proxy(
    new NextRequest(`http://studio${path}`, {
      headers: { ...headers, ...(authorization ? { authorization } : {}) },
    })
  )

describe('self-hosted proxy', () => {
  beforeEach(() => {
    resetLoginGuard()
    setDirectoryForTests(directory())
    pendingAuditEntries().length = 0
    vi.stubEnv('DASHBOARD_USERNAME', 'admin')
    vi.stubEnv('DASHBOARD_PASSWORD', 'pass:word')
  })

  it.each([
    '/api/platform/projects',
    '/api/v1/projects/default/compute/tasks',
    '/api/v1/projects/default/compute/nodes',
    '/api/mcp/other',
    '/projects/shop/mcp/other',
    '/api/v1/projects/default/api-keys',
    '/v1',
    '/api/platform/auth/default/config',
    '/_next/data/build/project/default.json',
    '/sign-in/other',
    '/img/../api/platform/projects.png',
  ])('refuses %s without a login or session', async (path) => {
    for (const authorization of [undefined, basic('admin:wrong'), 'Bearer x']) {
      const res = await send(path, authorization)
      expect(res?.status).toBe(401)
      // No "WWW-Authenticate: Basic", which would open the browser's own login prompt
      expect(res?.headers.get('www-authenticate')).toBeNull()
    }
  })

  it.each([
    ['/', 'http://studio/sign-in'],
    ['/project/default', 'http://studio/sign-in?returnTo=%2Fproject%2Fdefault'],
    ['/org/acme/general?x=1', 'http://studio/sign-in?returnTo=%2Forg%2Facme%2Fgeneral%3Fx%3D1'],
  ])('sends a browser opening %s to the sign-in page', async (path, location) => {
    const res = await send(path, undefined, {
      accept: 'text/html,application/xhtml+xml',
    })
    expect(res?.status).toBe(307)
    expect(res?.headers.get('location')).toBe(location)
  })

  it.each([
    '/sign-in',
    '/api/self-hosted/sign-in',
    '/api/self-hosted/sign-out',
    '/api/self-hosted/gateway-check',
    '/img/socket-dark-logo.svg',
    '/favicon/favicon.ico',
  ])('serves %s without a session', async (path) => {
    expect(await send(path)).toBeUndefined()
  })

  it('lets a valid session through and keeps it away from API routes', async () => {
    const session = createDashboardSession() as string
    const res = await send('/api/platform/projects', undefined, {
      cookie: `theme=dark; ${DASHBOARD_SESSION_COOKIE}=${session}`,
    })
    expect(res?.status).toBe(200)
    expect(res?.headers.get('x-middleware-request-cookie')).toBe('theme=dark')
  })

  it('refuses a forged, expired or foreign session', async () => {
    const session = createDashboardSession() as string
    const expired = createDashboardSession(
      Date.now() - (DASHBOARD_SESSION_MAX_AGE_SECONDS + 60) * 1000
    )
    vi.stubEnv('DASHBOARD_PASSWORD', 'other')
    const foreign = createDashboardSession()
    vi.stubEnv('DASHBOARD_PASSWORD', 'pass:word')

    const [version, payload] = session.split('.')
    const longer = Buffer.from(JSON.stringify({ exp: 9999999999 })).toString('base64url')
    for (const value of [
      expired,
      foreign,
      `${version}.${longer}.${session.split('.')[2]}`,
      `${version}.${payload}.x`,
      'v1',
      '',
    ]) {
      const res = await send('/api/platform/projects', undefined, {
        cookie: `${DASHBOARD_SESSION_COOKIE}=${value}`,
      })
      expect(res?.status).toBe(401)
    }
  })

  it('lets the right login through without passing it on to API routes', async () => {
    const res = await send('/api/platform/projects', basic('admin:pass:word'))
    expect(res?.status).toBe(200)
    expect(res?.headers.get('x-middleware-override-headers') ?? '').not.toContain('authorization')
  })

  it.each([
    '/mcp',
    '/api/mcp',
    '/projects/shop/mcp',
    '/v1/projects',
    '/v1/projects/abcdefghijklmnopqrst/database/query',
    '/api/management/v1/projects',
    '/api/v1/projects/default/compute/heartbeat',
    '/api/v1/projects/default/compute/tasks/task_1/result',
    '/api/platform/auth/default/templates/recovery',
  ])('leaves %s to its own key check', async (path) => {
    expect(await send(path)).toBeUndefined()
  })

  it.each(['/sign-up', '/forgot-password', '/org/acme/billing', '/integrations/vercel/install'])(
    'sends the hosted-only page %s home, signed in or not',
    async (path) => {
      for (const authorization of [undefined, basic('admin:pass:word')]) {
        const res = await send(path, authorization, { accept: 'text/html' })
        expect(res?.status).toBe(307)
        expect(res?.headers.get('location')).toBe('http://studio/')
      }
    }
  )

  it('counts a wrong login sent with a request as a failed sign-in', async () => {
    const from = { 'x-forwarded-for': '203.0.113.9, 10.0.0.2' }
    for (let i = 0; i < 10; i++) {
      expect((await send('/api/platform/projects', basic(`admin:guess${i}`), from))?.status).toBe(
        401
      )
    }
    expect((await send('/api/platform/projects', basic('admin:pass:word'), from))?.status).toBe(429)
    // A session that already exists keeps working
    const session = createDashboardSession() as string
    const res = await send('/api/platform/projects', undefined, {
      ...from,
      cookie: `${DASHBOARD_SESSION_COOKIE}=${session}`,
    })
    expect(res?.status).toBe(200)
  })

  it('refuses a session that was signed out', async () => {
    const session = createDashboardSession() as string
    markSignedOut(sessionFingerprint(session), Date.now() + 60_000)
    const res = await send('/api/platform/projects', undefined, {
      cookie: `${DASHBOARD_SESSION_COOKIE}=${session}`,
    })
    expect(res?.status).toBe(401)
  })

  it('lets only the dashboard itself change things with the session', async () => {
    const cookie = `${DASHBOARD_SESSION_COOKIE}=${createDashboardSession()}`
    const write = (headers: Record<string, string>) =>
      proxy(
        new NextRequest('http://studio/api/platform/pg-meta/default/query', {
          method: 'POST',
          headers: {
            cookie,
            'x-forwarded-host': 'dashboard.example.com',
            ...headers,
          },
        })
      )
    expect((await write({}))?.status).toBe(200)
    expect(
      (
        await write({
          origin: 'https://dashboard.example.com',
          'sec-fetch-site': 'same-origin',
        })
      )?.status
    ).toBe(200)
    expect(
      (
        await write({
          origin: 'https://app.example.com',
          'sec-fetch-site': 'same-site',
        })
      )?.status
    ).toBe(403)
    expect((await write({ origin: 'https://evil.example' }))?.status).toBe(403)
    expect((await write({ origin: 'null' }))?.status).toBe(403)
  })

  describe('roles', () => {
    it('tells API routes who is asking, and drops what the request claimed itself', async () => {
      const res = await ask('GET', '/api/platform/profile', {
        ...as(DEVELOPER),
        'x-socket-caller': `${OWNER}.forged`,
        'x-socket-role': '1',
      })
      expect(res?.status).toBe(200)
      expect(res?.headers.get('x-middleware-request-x-socket-caller')).toBe(
        callerHeaderValue(DEVELOPER)
      )
      expect(res?.headers.get('x-middleware-request-x-socket-role')).toBe('3')
    })

    it('never hands a made-up identity to a route that is open to everyone', async () => {
      const res = await ask('POST', '/api/self-hosted/sign-in', { 'x-socket-caller': `${OWNER}.x` })
      expect(res?.headers.get('x-middleware-request-x-socket-caller')).toBeNull()
      expect(res?.headers.get('x-middleware-override-headers') ?? '').not.toContain(
        'x-socket-caller'
      )
    })

    it.each([
      // [who, method, path, expected status]
      [READER, 'GET', '/api/platform/pg-meta/default/tables', 200],
      [READER, 'POST', '/api/platform/pg-meta/default/query', 403],
      [READER, 'GET', '/api/platform/projects/default/api-keys', 403],
      [READER, 'GET', '/api/v1/projects/default/api-keys', 403],
      [READER, 'GET', '/api/platform/auth/default/config', 403],
      [READER, 'GET', '/api/platform/database/default/export', 403],
      [READER, 'DELETE', '/api/platform/storage/default/buckets/files', 403],
      [READER, 'POST', '/api/platform/storage/default/buckets/files/objects/list', 200],
      [READER, 'GET', '/api/platform/organizations/acme/audit', 403],
      [DEVELOPER, 'POST', '/api/platform/pg-meta/ownstack/query', 200],
      [DEVELOPER, 'GET', '/api/v1/projects/ownstack/api-keys', 200],
      // The first project shares its database with Socket's own tables
      [DEVELOPER, 'POST', '/api/platform/pg-meta/default/query', 403],
      [DEVELOPER, 'GET', '/api/v1/projects/default/api-keys', 403],
      [DEVELOPER, 'GET', '/api/platform/projects/default', 200],
      [DEVELOPER, 'GET', '/api/platform/projects/ownstack/something-new', 403],
      [DEVELOPER, 'POST', '/api/platform/projects/ownstack/api-keys/temporary', 200],
      [DEVELOPER, 'PATCH', '/api/platform/auth/default/config', 403],
      [DEVELOPER, 'DELETE', '/api/platform/projects/default', 403],
      [DEVELOPER, 'POST', '/api/platform/projects/default/pause', 403],
      [DEVELOPER, 'POST', '/api/platform/organizations/acme/members/invitations', 403],
      [DEVELOPER, 'DELETE', `/api/platform/organizations/acme/members/${READER}`, 403],
      [DEVELOPER, 'POST', '/api/platform/projects', 403],
      [DEVELOPER, 'POST', '/api/platform/profile/access-tokens', 403],
      [DEVELOPER, 'POST', '/api/self-hosted/updates', 403],
      [ADMINISTRATOR, 'PATCH', '/api/platform/auth/default/config', 200],
      [ADMINISTRATOR, 'POST', '/api/platform/organizations/acme/members/invitations', 200],
      [ADMINISTRATOR, 'GET', '/api/platform/organizations/acme/audit', 200],
      [ADMINISTRATOR, 'DELETE', '/api/platform/projects/default', 200],
      [ADMINISTRATOR, 'DELETE', '/api/platform/organizations/acme', 403],
      [ADMINISTRATOR, 'POST', '/api/platform/organizations', 403],
      [ADMINISTRATOR, 'POST', '/api/self-hosted/updates', 403],
      [ADMINISTRATOR, 'POST', '/api/platform/profile/access-tokens', 403],
      [ADMINISTRATOR, 'POST', '/api/some/route/nobody/listed', 403],
      [OWNER, 'DELETE', '/api/platform/organizations/acme', 200],
      [OWNER, 'POST', '/api/self-hosted/updates', 200],
      [OWNER, 'POST', '/api/some/route/nobody/listed', 200],
      // The owner of another organization is nobody here
      [OUTSIDER, 'GET', '/api/platform/pg-meta/default/tables', 403],
      [OUTSIDER, 'POST', '/api/platform/pg-meta/default/query', 403],
      [OUTSIDER, 'GET', '/api/platform/organizations/acme/members', 403],
      [OUTSIDER, 'POST', '/api/self-hosted/updates', 403],
      [OUTSIDER, 'POST', '/api/platform/organizations', 403],
      [OUTSIDER, 'POST', '/api/platform/pg-meta/otherproject/query', 200],
      [OUTSIDER, 'DELETE', '/api/v1/branches/branch1', 200],
      [DEVELOPER, 'DELETE', '/api/v1/branches/branch1', 403],
      [DEVELOPER, 'GET', '/api/platform/projects/nosuchproject', 404],
      // The server login owns every organization
      [OWNER, 'POST', '/api/platform/pg-meta/otherproject/query', 200],
      [OWNER, 'DELETE', '/api/platform/organizations/other', 200],
    ])('%s %s %s answers %i', async (who, method, path, status) => {
      expect((await ask(method, path, as(who)))?.status).toBe(status)
    })

    it('says which role is missing', async () => {
      const res = await ask('POST', '/api/platform/pg-meta/default/query', as(READER))
      expect(await res?.json()).toMatchObject({
        message: expect.stringContaining('Read-only'),
      })
    })

    it('ends the sessions of someone who was removed or signed out everywhere', async () => {
      const headers = as(DEVELOPER)
      expect((await ask('GET', '/api/platform/profile', headers))?.status).toBe(200)

      setDirectoryForTests(directory({ sessionsValidFromMs: Date.now() + 60_000 }))
      expect((await ask('GET', '/api/platform/profile', headers))?.status).toBe(401)

      setDirectoryForTests(directory())
      const gone = as('99999999-0000-0000-0000-000000000009')
      expect((await ask('GET', '/api/platform/profile', gone))?.status).toBe(401)
    })

    it('treats a session of the shared login of older versions as the first owner', async () => {
      // What 0.9.x made: no person, only an end time
      const real = createDashboardSession() as string
      const payload = Buffer.from(
        JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, sid: 'old' })
      ).toString('base64url')
      const key = createHmac('sha256', process.env.AUTH_JWT_SECRET || 'socket-dashboard')
        .update('socket-dashboard-session:admin:pass:word')
        .digest()
      const signature = createHmac('sha256', key).update(payload).digest('base64url')
      expect(real.startsWith('v2.')).toBe(true)

      const res = await ask('POST', '/api/self-hosted/updates', {
        cookie: `${DASHBOARD_SESSION_COOKIE}=v1.${payload}.${signature}`,
      })
      expect(res?.status).toBe(200)
      expect(res?.headers.get('x-middleware-request-x-socket-caller')).toBe(
        callerHeaderValue(OWNER)
      )
    })

    it('refuses the login sent with a request once the server login has two-step sign-in', async () => {
      setDirectoryForTests(directory({ twoStep: true }))
      const res = await send('/api/platform/projects', basic('admin:pass:word'))
      expect(res?.status).toBe(401)
      expect(await res?.json()).toMatchObject({ message: expect.stringContaining('Two-step') })
    })

    it('records changes and refusals with the person who asked', async () => {
      await ask('POST', '/api/platform/storage/ownstack/buckets', as(DEVELOPER))
      await ask('DELETE', '/api/platform/projects/default', as(DEVELOPER))
      await ask('GET', '/api/platform/pg-meta/ownstack/tables', as(DEVELOPER))
      await ask('GET', '/api/v1/projects/ownstack/api-keys', as(DEVELOPER))
      await ask('GET', '/api/v1/projects/ownstack/api-keys', as(DEVELOPER))

      expect(pendingAuditEntries()).toMatchObject([
        { actorId: DEVELOPER, action: 'storage.create', projectRef: 'ownstack', status: null },
        { actorId: DEVELOPER, action: 'project.delete', status: 403 },
        // Reading keys is recorded once, not on every page
        { actorId: DEVELOPER, action: 'keys.view', projectRef: 'ownstack' },
      ])
    })
  })
})
