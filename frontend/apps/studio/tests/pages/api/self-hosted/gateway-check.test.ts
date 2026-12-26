import { createMocks } from 'node-mocks-http'
import { afterEach, describe, expect, it, vi } from 'vitest'

import handler from '@/pages/api/self-hosted/gateway-check'

vi.mock('@/lib/constants', () => ({ IS_PLATFORM: false }))

const check = () => {
  const { req, res } = createMocks({ method: 'GET' })
  handler(req, res)
  return { status: res._getStatusCode(), body: res._getJSONData() }
}

describe('GET /api/self-hosted/gateway-check', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('tells Kong the dashboard is guarded when a login is set', () => {
    vi.stubEnv('DASHBOARD_USERNAME', 'admin')
    vi.stubEnv('DASHBOARD_PASSWORD', 'a-password')

    expect(check()).toEqual({ status: 200, body: { sign_in: true } })
  })

  it('keeps Kong closed when Studio has no dashboard login', () => {
    vi.stubEnv('DASHBOARD_USERNAME', '')
    vi.stubEnv('DASHBOARD_PASSWORD', '')

    const res = check()
    expect(res.status).toBe(503)
    expect(res.body.sign_in).toBe(false)
  })
})
