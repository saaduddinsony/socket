import { createMocks } from 'node-mocks-http'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  DASHBOARD_SESSION_COOKIE,
  hasValidDashboardSession,
} from '@/lib/api/self-hosted/dashboard-auth'

import { safeReturnTo } from '@/lib/api/self-hosted/return-to'

vi.mock('@/lib/constants', () => ({ IS_PLATFORM: false }))
// Signing out also writes to the database, which is not there in this test
const executeQuery = vi.fn(async (_: unknown) => ({
  data: [],
  error: undefined,
}))
vi.mock('@/lib/api/self-hosted/query', () => ({
  executeQuery: (args: unknown) => executeQuery(args),
}))
vi.mock('@/lib/api/self-hosted/metadata', () => ({
  ensureMetadataSchema: async () => {},
  getSocketOrganizationBySlug: async () => null,
}))

// The accounts as the database would hold them
const SERVER_LOGIN = '00000000-0000-0000-0000-000000000001'
type FakeAccount = {
  id: string
  email: string
  username: string | null
  password_hash: string | null
  is_server_login: boolean
  totp_secret: string | null
  totp_enabled_at: string | null
}
const accounts = new Map<string, FakeAccount>()
const database = { down: false }
const signedIn: string[] = []
const ifUp = <T>(value: T): T => {
  if (database.down) throw new Error('fetch failed')
  return value
}
const { DamagedServerLoginError } = vi.hoisted(() => ({
  DamagedServerLoginError: class extends Error {},
}))
vi.mock('@/lib/api/self-hosted/team/accounts', () => ({
  DamagedServerLoginError,
  hasTwoStep: (account: FakeAccount) => !!account.totp_enabled_at && !!account.totp_secret,
  getServerLoginAccount: async () => {
    if (serverLoginTwoStep.damaged) throw new DamagedServerLoginError('run this command')
    return ifUp(accounts.get(SERVER_LOGIN) ?? null)
  },
  getAccount: async (id: string) => ifUp(accounts.get(id) ?? null),
  getAccountByLogin: async (login: string) =>
    ifUp(
      [...accounts.values()].find(
        (account) =>
          account.email === login.trim().toLowerCase() ||
          account.username?.toLowerCase() === login.trim().toLowerCase()
      ) ?? null
    ),
  recordSignIn: async (id: string) => {
    signedIn.push(id)
  },
  checkSecondStep: async (_: FakeAccount, code: unknown) =>
    code === '123456' ? 'code' : code === 'abcd-efgh-jkmn' ? 'recovery' : null,
}))
const serverLoginTwoStep: { known: boolean | undefined; damaged?: boolean } = { known: undefined }
vi.mock('@/lib/api/self-hosted/team/directory', () => ({
  lastKnownServerLoginTwoStep: () => serverLoginTwoStep.known,
}))
const recordAudit = vi.fn((_: { action: string; actorEmail?: string | null }) => {})
vi.mock('@/lib/api/self-hosted/team/audit', () => ({
  recordAudit: (entry: { action: string }) => recordAudit(entry),
}))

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
    ;(await import('@/lib/api/self-hosted/login-guard')).resetLoginGuard()
    executeQuery.mockClear()
    recordAudit.mockClear()
    signedIn.length = 0
    database.down = false
    serverLoginTwoStep.known = undefined
    serverLoginTwoStep.damaged = false
    const { hashPassword } = await import('@/lib/api/self-hosted/team/passwords')
    accounts.clear()
    accounts.set(SERVER_LOGIN, {
      id: SERVER_LOGIN,
      email: 'admin@socket.dev',
      username: 'admin',
      password_hash: null,
      is_server_login: true,
      totp_secret: null,
      totp_enabled_at: null,
    })
    accounts.set('ada', {
      id: 'ada',
      email: 'ada@example.com',
      username: 'ada',
      password_hash: await hashPassword('ada long password'),
      is_server_login: false,
      totp_secret: null,
      totp_enabled_at: null,
    })
    signIn = (await import('@/pages/api/self-hosted/sign-in')).default
    signOut = (await import('@/pages/api/self-hosted/sign-out')).default
  })

  it('starts a session for the right login', async () => {
    const { status, cookie } = await post(signIn, {
      username: 'admin',
      password: 'pass:word',
    })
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

  it('stops a caller that sends a made-up address with every guess', async () => {
    for (let i = 0; i < 30; i++) {
      const from = { 'x-forwarded-for': `198.51.100.${i}, 192.0.2.50` }
      expect((await post(signIn, { username: 'admin', password: 'x' }, from)).status).toBe(401)
    }
    const from = { 'x-forwarded-for': '198.51.100.99, 192.0.2.50' }
    expect((await post(signIn, { username: 'admin', password: 'pass:word' }, from)).status).toBe(
      429
    )
  })

  it('ends the session on the server when signing out', async () => {
    const { cookie } = await post(signIn, {
      username: 'admin',
      password: 'pass:word',
    })
    const value = cookie?.split(';')[0].slice(DASHBOARD_SESSION_COOKIE.length + 1) as string
    const auth = await import('@/lib/api/self-hosted/dashboard-auth')
    expect(auth.hasValidDashboardSession(value)).toBe(true)

    const { req, res } = createMocks({
      method: 'POST',
      cookies: { [DASHBOARD_SESSION_COOKIE]: value },
    })
    await signOut(req, res)
    expect(res._getStatusCode()).toBe(200)
    // A copy of the cookie no longer works, and only a fingerprint of it was stored
    expect(auth.hasValidDashboardSession(value)).toBe(false)
    expect(executeQuery).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(executeQuery.mock.calls[0][0])).not.toContain(value)
  })

  const sessionOf = async (cookie: string | undefined) => {
    const auth = await import('@/lib/api/self-hosted/dashboard-auth')
    const value = cookie?.split(';')[0].slice(DASHBOARD_SESSION_COOKIE.length + 1)
    return auth.dashboardSessionIdentity(value)
  }

  it('signs the login from the server settings in as the server login', async () => {
    const { status, cookie } = await post(signIn, { username: 'admin', password: 'pass:word' })
    expect(status).toBe(200)
    expect((await sessionOf(cookie))?.userId).toBe(SERVER_LOGIN)
    expect(signedIn).toEqual([SERVER_LOGIN])
    expect(recordAudit.mock.calls.map(([entry]) => entry.action)).toEqual(['sign_in'])
  })

  it('signs a person in with their email or username and their own password', async () => {
    for (const username of ['ada@example.com', 'ADA@Example.com ', 'ada']) {
      const { status, cookie } = await post(signIn, { username, password: 'ada long password' })
      expect(status).toBe(200)
      expect((await sessionOf(cookie))?.userId).toBe('ada')
    }
  })

  it.each([
    // Somebody else's password, the server password for a person, and the other way round
    { username: 'ada', password: 'pass:word' },
    { username: 'admin', password: 'ada long password' },
    { username: 'admin@socket.dev', password: 'pass:word' },
    { username: 'ada', password: '' },
    { username: 'nobody@example.com', password: 'ada long password' },
  ])('refuses %o and records it', async (body) => {
    const { status, cookie } = await post(signIn, body)
    expect(status).toBe(401)
    expect(cookie).toBeUndefined()
    expect(recordAudit.mock.calls.map(([entry]) => entry.action)).toEqual(['sign_in.failed'])
  })

  it('never signs the server login in with a stored password', async () => {
    const { hashPassword } = await import('@/lib/api/self-hosted/team/passwords')
    accounts.get(SERVER_LOGIN)!.password_hash = await hashPassword('planted password')
    for (const username of ['admin', 'admin@socket.dev']) {
      expect((await post(signIn, { username, password: 'planted password' })).status).toBe(401)
    }
  })

  it('asks for a code after the password when two-step sign-in is on', async () => {
    Object.assign(accounts.get('ada')!, { totp_secret: 'sealed', totp_enabled_at: '2026-01-01' })

    const first = await post(signIn, { username: 'ada', password: 'ada long password' })
    expect(first.status).toBe(200)
    expect(first.body.two_step).toBe(true)
    expect(first.cookie).toBeUndefined()
    expect(signedIn).toEqual([])

    const wrong = await post(signIn, { ticket: first.body.ticket, code: '000000' })
    expect(wrong.status).toBe(401)
    expect(wrong.cookie).toBeUndefined()

    const right = await post(signIn, { ticket: first.body.ticket, code: '123456' })
    expect(right.status).toBe(200)
    expect((await sessionOf(right.cookie))?.userId).toBe('ada')

    const recovery = await post(signIn, { ticket: first.body.ticket, code: 'abcd-efgh-jkmn' })
    expect(recovery.status).toBe(200)
  })

  it('takes neither a made-up ticket nor a session cookie as a ticket', async () => {
    Object.assign(accounts.get('ada')!, { totp_secret: 'sealed', totp_enabled_at: '2026-01-01' })
    const auth = await import('@/lib/api/self-hosted/dashboard-auth')
    for (const ticket of ['', 'ada', 'x.y', auth.createDashboardSession(Date.now(), 'ada')]) {
      const answer = await post(signIn, { ticket, code: '123456' })
      expect(answer.status).toBe(401)
      expect(answer.cookie).toBeUndefined()
    }
    // A ticket is no session either
    const ticket = auth.createTwoStepTicket('ada')
    expect(auth.hasValidDashboardSession(ticket)).toBe(false)
  })

  it('stops wrong codes after ten tries, from whatever address they come', async () => {
    Object.assign(accounts.get('ada')!, { totp_secret: 'sealed', totp_enabled_at: '2026-01-01' })
    const { body } = await post(signIn, { username: 'ada', password: 'ada long password' })
    for (let i = 0; i < 10; i++) {
      const from = { 'x-forwarded-for': `203.0.113.${i}, 192.0.2.${i}` }
      expect((await post(signIn, { ticket: body.ticket, code: '000000' }, from)).status).toBe(401)
    }
    const from = { 'x-forwarded-for': '203.0.113.200, 192.0.2.200' }
    expect((await post(signIn, { ticket: body.ticket, code: '123456' }, from)).status).toBe(429)
  })

  it('stops guesses at one login name that come from many addresses', async () => {
    for (let i = 0; i < 30; i++) {
      const from = { 'x-forwarded-for': `203.0.113.${i}, 192.0.2.${i}` }
      await post(signIn, { username: 'Ada', password: 'x' }, from)
    }
    const from = { 'x-forwarded-for': '203.0.113.200, 192.0.2.200' }
    expect(
      (await post(signIn, { username: 'ada', password: 'ada long password' }, from)).status
    ).toBe(429)
    // Somebody else, from the same new address, is not affected
    expect((await post(signIn, { username: 'admin', password: 'pass:word' }, from)).status).toBe(
      200
    )
  })

  it('answers that the database is down instead of letting anyone in', async () => {
    database.down = true
    const answer = await post(signIn, { username: 'ada', password: 'ada long password' })
    expect(answer.status).toBe(503)
    expect(answer.cookie).toBeUndefined()
  })

  it('lets the server login in without the database only when it is known to have no second step', async () => {
    database.down = true
    const login = { username: 'admin', password: 'pass:word' }

    // Never read: nobody can say whether a code is owed
    serverLoginTwoStep.known = undefined
    expect((await post(signIn, login)).status).toBe(503)

    serverLoginTwoStep.known = true
    const refused = await post(signIn, login)
    expect(refused.status).toBe(503)
    expect(refused.cookie).toBeUndefined()

    serverLoginTwoStep.known = false
    const answer = await post(signIn, login)
    expect(answer.status).toBe(200)
    expect((await sessionOf(answer.cookie))?.userId).toBe(SERVER_LOGIN)
    // ...and a wrong password stays wrong
    expect((await post(signIn, { username: 'admin', password: 'x' })).status).not.toBe(200)
  })

  it('says what to do when the record of the server login is not believed', async () => {
    serverLoginTwoStep.damaged = true
    serverLoginTwoStep.known = false
    // A session would open nothing, and send whoever gets it back to the sign-in page
    const answer = await post(signIn, { username: 'admin', password: 'pass:word' })
    expect(answer.status).toBe(403)
    expect(answer.cookie).toBeUndefined()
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
