import { createMocks } from 'node-mocks-http'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/constants', () => ({ IS_PLATFORM: false }))
vi.mock('@/lib/api/apiWrapper', () => ({
  default: (req: unknown, res: unknown, handler: (req: unknown, res: unknown) => unknown) =>
    handler(req, res),
}))

const call = async (
  handler: (req: any, res: any) => unknown,
  method: 'GET' | 'POST' | 'DELETE',
  options: { body?: Record<string, unknown>; query?: Record<string, string> } = {}
) => {
  const { req, res } = createMocks({ method, ...options })
  await handler(req, res)
  return { status: res._getStatusCode(), body: JSON.parse(res._getData()) }
}

describe('third-party auth on a self-hosted server', () => {
  it('lists nothing and refuses to add a provider that no service would use', async () => {
    const handler = (await import('@/pages/api/v1/projects/[ref]/config/auth/third-party-auth'))
      .default
    const query = { ref: 'default' }

    const added = await call(handler, 'POST', {
      query,
      body: { oidc_issuer_url: 'https://example.clerk.accounts.dev' },
    })
    expect(added.status).toBe(501)
    expect(added.body.error.message).toMatch(/not available/)

    const listed = await call(handler, 'GET', { query })
    expect(listed.status).toBe(200)
    expect(listed.body).toEqual([])
  })
})

describe('audit logs on a self-hosted server', () => {
  it('returns no made-up entries for the account', async () => {
    const handler = (await import('@/pages/api/platform/profile/audit')).default
    const { status, body } = await call(handler, 'GET')
    expect(status).toBe(200)
    expect(body.result).toEqual([])
  })

  it('returns no made-up entries for an organization', async () => {
    const handler = (await import('@/pages/api/platform/organizations/[slug]/audit')).default
    const { status, body } = await call(handler, 'GET', { query: { slug: 'default-org-slug' } })
    expect(status).toBe(200)
    expect(body.result).toEqual([])
  })
})
