import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { proxy } from '../proxy'

vi.mock('@/lib/constants', () => ({ IS_PLATFORM: false }))

const basic = (value: string) => `Basic ${Buffer.from(value).toString('base64')}`
const send = (path: string, authorization?: string) =>
  proxy(
    new NextRequest(`http://studio${path}`, {
      headers: authorization ? { authorization } : {},
    })
  )

describe('self-hosted proxy', () => {
  beforeEach(() => {
    vi.stubEnv('DASHBOARD_USERNAME', 'admin')
    vi.stubEnv('DASHBOARD_PASSWORD', 'pass:word')
  })

  it.each([
    '/',
    '/project/default',
    '/api/platform/projects',
    '/api/v1/projects/default/compute/tasks',
    '/api/v1/projects/default/compute/nodes',
    '/api/mcp/other',
    '/api/platform/auth/default/config',
  ])('asks for the dashboard login on %s', (path) => {
    for (const authorization of [undefined, basic('admin:wrong'), 'Bearer x']) {
      const res = send(path, authorization)
      expect(res?.status).toBe(401)
      expect(res?.headers.get('www-authenticate')).toMatch(/^Basic/)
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
    '/api/v1/projects/default/compute/heartbeat',
    '/api/v1/projects/default/compute/tasks/task_1/result',
    '/api/platform/auth/default/templates/recovery',
  ])('leaves %s to its own key check', (path) => {
    expect(send(path)).toBeUndefined()
  })

  it('answers 404 for OAuth discovery so MCP clients use the API key', () => {
    expect(send('/.well-known/oauth-protected-resource/mcp')?.status).toBe(404)
  })
})
