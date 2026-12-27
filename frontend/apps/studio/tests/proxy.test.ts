import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { proxy } from '../proxy'
import {
  createDashboardSession,
  DASHBOARD_SESSION_COOKIE,
  DASHBOARD_SESSION_MAX_AGE_SECONDS,
} from '@/lib/api/self-hosted/dashboard-auth'
import {
  markSignedOut,
  resetLoginGuard,
  sessionFingerprint,
} from '@/lib/api/self-hosted/login-guard'

vi.mock('@/lib/constants', () => ({ IS_PLATFORM: false }))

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
  ])('refuses %s without a login or session', (path) => {
    for (const authorization of [undefined, basic('admin:wrong'), 'Bearer x']) {
      const res = send(path, authorization)
      expect(res?.status).toBe(401)
      // No "WWW-Authenticate: Basic", which would open the browser's own login prompt
      expect(res?.headers.get('www-authenticate')).toBeNull()
    }
  })

  it.each([
    ['/', 'http://studio/sign-in'],
    ['/project/default', 'http://studio/sign-in?returnTo=%2Fproject%2Fdefault'],
    ['/org/acme/general?x=1', 'http://studio/sign-in?returnTo=%2Forg%2Facme%2Fgeneral%3Fx%3D1'],
  ])('sends a browser opening %s to the sign-in page', (path, location) => {
    const res = send(path, undefined, {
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
  ])('serves %s without a session', (path) => {
    expect(send(path)).toBeUndefined()
  })

  it('lets a valid session through and keeps it away from API routes', () => {
    const session = createDashboardSession() as string
    const res = send('/api/platform/projects', undefined, {
      cookie: `theme=dark; ${DASHBOARD_SESSION_COOKIE}=${session}`,
    })
    expect(res?.status).toBe(200)
    expect(res?.headers.get('x-middleware-request-cookie')).toBe('theme=dark')
  })

  it('refuses a forged, expired or foreign session', () => {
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
      const res = send('/api/platform/projects', undefined, {
        cookie: `${DASHBOARD_SESSION_COOKIE}=${value}`,
      })
      expect(res?.status).toBe(401)
    }
  })

  it('lets the right login through without passing it on to API routes', () => {
    const res = send('/api/platform/projects', basic('admin:pass:word'))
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
  ])('leaves %s to its own key check', (path) => {
    expect(send(path)).toBeUndefined()
  })

  it.each(['/sign-up', '/forgot-password', '/org/acme/billing', '/integrations/vercel/install'])(
    'sends the hosted-only page %s home, signed in or not',
    (path) => {
      for (const authorization of [undefined, basic('admin:pass:word')]) {
        const res = send(path, authorization, { accept: 'text/html' })
        expect(res?.status).toBe(307)
        expect(res?.headers.get('location')).toBe('http://studio/')
      }
    }
  )

  it('counts a wrong login sent with a request as a failed sign-in', () => {
    const from = { 'x-forwarded-for': '203.0.113.9, 10.0.0.2' }
    for (let i = 0; i < 10; i++) {
      expect(send('/api/platform/projects', basic(`admin:guess${i}`), from)?.status).toBe(401)
    }
    expect(send('/api/platform/projects', basic('admin:pass:word'), from)?.status).toBe(429)
    // A session that already exists keeps working
    const session = createDashboardSession() as string
    const res = send('/api/platform/projects', undefined, {
      ...from,
      cookie: `${DASHBOARD_SESSION_COOKIE}=${session}`,
    })
    expect(res?.status).toBe(200)
  })

  it('refuses a session that was signed out', () => {
    const session = createDashboardSession() as string
    markSignedOut(sessionFingerprint(session), Date.now() + 60_000)
    const res = send('/api/platform/projects', undefined, {
      cookie: `${DASHBOARD_SESSION_COOKIE}=${session}`,
    })
    expect(res?.status).toBe(401)
  })

  it('lets only the dashboard itself change things with the session', () => {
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
    expect(write({})?.status).toBe(200)
    expect(
      write({
        origin: 'https://dashboard.example.com',
        'sec-fetch-site': 'same-origin',
      })?.status
    ).toBe(200)
    expect(
      write({
        origin: 'https://app.example.com',
        'sec-fetch-site': 'same-site',
      })?.status
    ).toBe(403)
    expect(write({ origin: 'https://evil.example' })?.status).toBe(403)
    expect(write({ origin: 'null' })?.status).toBe(403)
  })

  it('answers 404 for OAuth discovery so MCP clients use the API key', () => {
    expect(send('/.well-known/oauth-protected-resource/mcp')?.status).toBe(404)
  })
})
