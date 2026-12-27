import { createHmac } from 'crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  callerHeaderValue,
  createDashboardSession,
  createTwoStepTicket,
  DASHBOARD_SESSION_MAX_AGE_SECONDS,
  dashboardSessionIdentity,
  hasValidDashboardSession,
  readCallerHeader,
  readTwoStepTicket,
  TWO_STEP_TICKET_SECONDS,
} from './dashboard-auth'

vi.mock('@/lib/constants', () => ({ IS_PLATFORM: false }))

const SERVER_LOGIN = '00000000-0000-0000-0000-000000000001'
const NOW = 1_800_000_000_123

/** A session as versions before personal logins made it */
function oldSession(now = NOW) {
  const key = createHmac('sha256', 'jwt-secret')
    .update('socket-dashboard-session:admin:pass:word')
    .digest()
  const payload = Buffer.from(
    JSON.stringify({ exp: Math.floor(now / 1000) + DASHBOARD_SESSION_MAX_AGE_SECONDS })
  ).toString('base64url')
  return `v1.${payload}.${createHmac('sha256', key).update(payload).digest('base64url')}`
}

describe('dashboard sessions', () => {
  beforeEach(() => {
    vi.stubEnv('DASHBOARD_USERNAME', 'admin')
    vi.stubEnv('DASHBOARD_PASSWORD', 'pass:word')
    vi.stubEnv('AUTH_JWT_SECRET', 'jwt-secret')
  })

  it('names the person a session belongs to, and when it started', () => {
    const session = createDashboardSession(NOW, 'ada') as string
    expect(dashboardSessionIdentity(session)).toEqual({
      userId: 'ada',
      issuedAtMs: NOW,
      expiresAtMs: (Math.floor(NOW / 1000) + DASHBOARD_SESSION_MAX_AGE_SECONDS) * 1000,
    })
    expect(hasValidDashboardSession(session, NOW)).toBe(true)
    expect(hasValidDashboardSession(session, NOW + 8 * 24 * 60 * 60 * 1000)).toBe(false)
  })

  it('makes every session different', () => {
    expect(createDashboardSession(NOW, 'ada')).not.toBe(createDashboardSession(NOW, 'ada'))
  })

  it('takes a session of the shared login of older versions for the server login', () => {
    expect(dashboardSessionIdentity(oldSession())).toMatchObject({
      userId: SERVER_LOGIN,
      issuedAtMs: Math.floor(NOW / 1000) * 1000,
    })
  })

  it('does not let a member relabel their session as one of the shared login', () => {
    const [, payload, signature] = (createDashboardSession(NOW, 'ada') as string).split('.')
    expect(dashboardSessionIdentity(`v1.${payload}.${signature}`)).toBeNull()
    // ...nor an old session be given a person
    const [, oldPayload, oldSignature] = oldSession().split('.')
    expect(dashboardSessionIdentity(`v2.${oldPayload}.${oldSignature}`)).toBeNull()
  })

  it('refuses a session that was changed or signed with another login', () => {
    const session = createDashboardSession(NOW, 'ada') as string
    const [version, payload, signature] = session.split('.')
    const other = Buffer.from(
      JSON.stringify({ exp: 9_999_999_999, iat: NOW / 1000, uid: SERVER_LOGIN, sid: 'x' })
    ).toString('base64url')
    expect(dashboardSessionIdentity(`${version}.${other}.${signature}`)).toBeNull()
    expect(dashboardSessionIdentity(`${version}.${payload}.`)).toBeNull()
    expect(dashboardSessionIdentity(`${session}.x`)).toBeNull()
    expect(dashboardSessionIdentity('')).toBeNull()

    vi.stubEnv('DASHBOARD_PASSWORD', 'another')
    expect(dashboardSessionIdentity(session)).toBeNull()
  })

  it('has no sessions when no login is set', () => {
    vi.stubEnv('DASHBOARD_PASSWORD', '')
    expect(createDashboardSession(NOW, 'ada')).toBeNull()
    expect(createTwoStepTicket('ada', NOW)).toBeNull()
    expect(callerHeaderValue('ada')).toBeNull()
  })
})

describe('the ticket between password and code', () => {
  beforeEach(() => {
    vi.stubEnv('DASHBOARD_USERNAME', 'admin')
    vi.stubEnv('DASHBOARD_PASSWORD', 'pass:word')
    vi.stubEnv('AUTH_JWT_SECRET', 'jwt-secret')
  })

  it('names the person for five minutes', () => {
    const ticket = createTwoStepTicket('ada', NOW)
    expect(readTwoStepTicket(ticket, NOW)).toBe('ada')
    expect(readTwoStepTicket(ticket, NOW + (TWO_STEP_TICKET_SECONDS - 1) * 1000)).toBe('ada')
    expect(readTwoStepTicket(ticket, NOW + (TWO_STEP_TICKET_SECONDS + 1) * 1000)).toBeNull()
  })

  it('is not a session, and a session is not a ticket', () => {
    const ticket = createTwoStepTicket('ada', NOW) as string
    const session = createDashboardSession(NOW, 'ada') as string
    expect(dashboardSessionIdentity(ticket)).toBeNull()
    expect(readTwoStepTicket(session, NOW)).toBeNull()
    // The same payload under the other label does not pass either
    const [, payload, signature] = ticket.split('.')
    expect(dashboardSessionIdentity(`v2.${payload}.${signature}`)).toBeNull()
    expect(dashboardSessionIdentity(`v1.${payload}.${signature}`)).toBeNull()
    expect(dashboardSessionIdentity(`v1.two-step:${payload}.${signature}`)).toBeNull()
    const [, sessionPayload, sessionSignature] = session.split('.')
    expect(readTwoStepTicket(`t1.${sessionPayload}.${sessionSignature}`, NOW)).toBeNull()
  })

  it('refuses anything that is not a ticket', () => {
    for (const value of [undefined, null, 5, {}, '', 't1..', 't1.e30.x']) {
      expect(readTwoStepTicket(value, NOW)).toBeNull()
    }
  })
})

describe('what the proxy tells the routes about the caller', () => {
  beforeEach(() => {
    vi.stubEnv('DASHBOARD_USERNAME', 'admin')
    vi.stubEnv('DASHBOARD_PASSWORD', 'pass:word')
    vi.stubEnv('AUTH_JWT_SECRET', 'jwt-secret')
  })

  it('is read back only when it carries the right signature', () => {
    const value = callerHeaderValue('ada') as string
    expect(readCallerHeader(value)).toBe('ada')
    expect(readCallerHeader([value])).toBe('ada')
    expect(readCallerHeader(value.replace('ada', SERVER_LOGIN))).toBeNull()
    expect(readCallerHeader('ada')).toBeNull()
    expect(readCallerHeader('ada.')).toBeNull()
    expect(readCallerHeader(undefined)).toBeNull()
    // A session's or a ticket's signature is no caller signature
    const [, payload, signature] = (createDashboardSession(NOW, 'ada') as string).split('.')
    expect(readCallerHeader(`${payload}.${signature}`)).toBeNull()
    expect(readCallerHeader(`v2.${payload}.${signature}`)).toBeNull()
  })
})
