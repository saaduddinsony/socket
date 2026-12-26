import { createMocks } from 'node-mocks-http'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  DASHBOARD_SESSION_COOKIE,
  hasValidDashboardSession,
} from '@/lib/api/self-hosted/dashboard-auth'

import { safeReturnTo } from '@/lib/api/self-hosted/return-to'

vi.mock('@/lib/constants', () => ({ IS_PLATFORM: false }))

type Handler = typeof import('@/pages/api/self-hosted/sign-in').default
let signIn: Handler
let signOut: Handler

const post = async (
  handler: Handler,
  body?: Record<string, unknown>,
  headers: Record<string, string> = {}
) => {
  const { req, res } = createMocks({ method: 'POST', body, headers })
  await handler(req, res)
  return {
    status: res._getStatusCode(),
    body: JSON.parse(res._getData()),
    cookie: res.getHeader('Set-Cookie') as string | undefined,
  }
}

describe('/api/self-hosted/sign-in', () => {
  beforeEach(async () => {
    vi.stubEnv('DASHBOARD_USERNAME', 'admin')
    vi.stubEnv('DASHBOARD_PASSWORD', 'pass:word')
    // A fresh module each time, so failed attempts of one test don't count in the next
    vi.resetModules()
    signIn = (await import('@/pages/api/self-hosted/sign-in')).default
    signOut = (await import('@/pages/api/self-hosted/sign-out')).default
  })

  it('starts a session for the right login', async () => {
    const { status, cookie } = await post(signIn, { username: 'admin', password: 'pass:word' })
    expect(status).toBe(200)
    expect(cookie).toMatch(/HttpOnly/)
    expect(cookie).toMatch(/SameSite=Lax/)
    expect(cookie).not.toMatch(/Secure/)
    const value = cookie?.split(';')[0].slice(DASHBOARD_SESSION_COOKIE.length + 1)
    expect(hasValidDashboardSession(value)).toBe(true)
  })

  it('marks the cookie Secure behind HTTPS', async () => {
    const { cookie } = await post(
      signIn,
      { username: 'admin', password: 'pass:word' },
      { 'x-forwarded-proto': 'https' }
    )
    expect(cookie).toMatch(/Secure/)
  })

  it.each([
    { username: 'admin', password: 'wrong' },
    { username: 'other', password: 'pass:word' },
    { username: 'admin' },
    { username: ['admin'], password: { $ne: '' } },
    {},
  ])('refuses %o', async (body) => {
    const { status, cookie } = await post(signIn, body)
    expect(status).toBe(401)
    expect(cookie).toBeUndefined()
  })

  it('stops accepting attempts from an address after ten failures', async () => {
    const from = { 'x-forwarded-for': '203.0.113.9' }
    for (let i = 0; i < 10; i++) {
      expect((await post(signIn, { username: 'admin', password: 'x' }, from)).status).toBe(401)
    }
    expect((await post(signIn, { username: 'admin', password: 'pass:word' }, from)).status).toBe(
      429
    )
    // Another address is not affected
    expect(
      (
        await post(
          signIn,
          { username: 'admin', password: 'pass:word' },
          { 'x-forwarded-for': '203.0.113.10' }
        )
      ).status
    ).toBe(200)
  })

  it('cannot sign in when no dashboard login is configured', async () => {
    vi.stubEnv('DASHBOARD_PASSWORD', '')
    expect((await post(signIn, { username: 'admin', password: '' })).status).toBe(503)
  })

  it('only answers POST', async () => {
    const { req, res } = createMocks({ method: 'GET' })
    await signIn(req, res)
    expect(res._getStatusCode()).toBe(405)
  })

  it('ends the session on sign-out', async () => {
    const { status, cookie } = await post(signOut)
    expect(status).toBe(200)
    expect(cookie).toMatch(new RegExp(`^${DASHBOARD_SESSION_COOKIE}=;`))
    expect(cookie).toMatch(/Max-Age=0/)
  })
})

describe('safeReturnTo', () => {
  it.each([
    ['/project/default', '/project/default'],
    ['/org/acme/general?x=1', '/org/acme/general?x=1'],
    ['https://example.com', '/'],
    ['//example.com', '/'],
    ['/\\example.com', '/'],
    ['/sign-in', '/'],
    ['/logout', '/'],
    [['/a', '/b'], '/a'],
    [undefined, '/'],
  ])('%s becomes %s', (value, expected) => {
    expect(safeReturnTo(value)).toBe(expected)
  })
})
