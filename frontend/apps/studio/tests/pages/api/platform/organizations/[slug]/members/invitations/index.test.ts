import { createMocks } from 'node-mocks-http'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// apiWrapper normally adds auth/stack handling; here it just runs the inner handler.
vi.mock('@/lib/api/apiWrapper', () => ({ default: (req: any, res: any, h: any) => h(req, res) }))

const accounts = vi.hoisted(() => ({ createInvitation: vi.fn(), listInvitations: vi.fn() }))
vi.mock('@/lib/api/self-hosted/team/accounts', () => accounts)

const request = vi.hoisted(() => ({
  requireCaller: vi.fn(),
  audit: vi.fn(),
  sendError: vi.fn((res: any, err: any) => res.status(500).json({ error: String(err) })),
}))
vi.mock('@/lib/api/self-hosted/team/request', () => request)
vi.mock('@/lib/api/self-hosted/team/directory', () => ({ roleIn: () => 1 }))
vi.mock('@/lib/api/self-hosted/team/roles', () => ({ roleName: (r: number) => `role-${r}` }))

const emitPlatformEvent = vi.hoisted(() => vi.fn(async (_e: unknown) => {}))
vi.mock('@/lib/api/self-hosted/platform-webhooks/deliver', () => ({ emitPlatformEvent }))
// events (memberData) is kept REAL, to prove the real payload carries no token

import handler from '@/pages/api/platform/organizations/[slug]/members/invitations/index'

describe('POST invitations emits member_invited', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    request.requireCaller.mockResolvedValue({ id: 'caller-1' })
    accounts.createInvitation.mockResolvedValue({
      id: 10,
      organization_id: 5,
      invited_email: 'sam@example.com',
      role_id: 3,
      resets_password: false,
      invited_at: 't',
      expires_at: 't',
      token: 'secret-invite-token', // the link; must NOT reach the webhook
    })
  })

  it('tells subscribed endpoints someone was invited, without the token', async () => {
    const { req, res } = createMocks({
      method: 'POST',
      query: { slug: 'acme' },
      body: { email: 'sam@example.com', role_id: 3 },
    })
    await handler(req as any, res as any)

    expect(res._getStatusCode()).toBe(201)
    expect(emitPlatformEvent).toHaveBeenCalledTimes(1)
    const event = emitPlatformEvent.mock.calls[0][0] as any
    expect(event).toMatchObject({
      type: 'organization.member_invited',
      organizationIds: [5],
      data: { organization_id: 5, email: 'sam@example.com', role_id: 3 },
    })
    expect(JSON.stringify(event)).not.toContain('secret-invite-token')
    expect(event.data).not.toHaveProperty('token')
  })

  it('does not emit when the invite itself fails', async () => {
    accounts.createInvitation.mockRejectedValue(new Error('already a member'))
    const { req, res } = createMocks({
      method: 'POST',
      query: { slug: 'acme' },
      body: { email: 'sam@example.com', role_id: 3 },
    })
    await handler(req as any, res as any)
    expect(emitPlatformEvent).not.toHaveBeenCalled()
  })
})
