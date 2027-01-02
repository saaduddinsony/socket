import { createMocks } from 'node-mocks-http'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api/apiWrapper', () => ({ default: (req: any, res: any, h: any) => h(req, res) }))
vi.mock('../index', () => ({ toMember: (m: any) => m }))

const accounts = vi.hoisted(() => ({
  removeMember: vi.fn(),
  changeMemberRole: vi.fn(),
  createPasswordResetLink: vi.fn(),
  resetMemberTwoStep: vi.fn(),
}))
vi.mock('@/lib/api/self-hosted/team/accounts', () => accounts)

const request = vi.hoisted(() => ({
  requireCaller: vi.fn(),
  audit: vi.fn(),
  sendError: vi.fn((res: any, err: any) => res.status(500).json({ error: String(err) })),
}))
vi.mock('@/lib/api/self-hosted/team/request', () => request)
vi.mock('@/lib/api/self-hosted/team/roles', () => ({ roleName: (r: number) => `role-${r}` }))
vi.mock('@/lib/api/self-hosted/team/team-error', () => ({
  TeamError: class extends Error {
    constructor(
      public status: number,
      message: string
    ) {
      super(message)
    }
  },
}))

const emitPlatformEvent = vi.hoisted(() => vi.fn(async (_e: unknown) => {}))
vi.mock('@/lib/api/self-hosted/platform-webhooks/deliver', () => ({ emitPlatformEvent }))

import handler from '@/pages/api/platform/organizations/[slug]/members/[gotrue_id]/index'

describe('DELETE member emits member_removed', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    request.requireCaller.mockResolvedValue({ id: 'caller-1' })
    accounts.removeMember.mockResolvedValue({
      id: 2,
      organization_id: 5,
      gotrue_id: 'member-9',
      primary_email: 'sam@example.com',
      role_id: 3,
    })
  })

  it('tells subscribed endpoints someone was removed', async () => {
    const { req, res } = createMocks({
      method: 'DELETE',
      query: { slug: 'acme', gotrue_id: 'member-9' },
    })
    await handler(req as any, res as any)

    expect(res._getStatusCode()).toBe(200)
    expect(emitPlatformEvent).toHaveBeenCalledTimes(1)
    expect(emitPlatformEvent.mock.calls[0][0]).toMatchObject({
      type: 'organization.member_removed',
      organizationIds: [5],
      data: { organization_id: 5, email: 'sam@example.com', role_id: 3 },
    })
  })

  it('does not emit for a role change (no such event is offered)', async () => {
    accounts.changeMemberRole.mockResolvedValue({
      id: 2,
      organization_id: 5,
      gotrue_id: 'member-9',
      primary_email: 'sam@example.com',
      role_id: 2,
    })
    const { req, res } = createMocks({
      method: 'PATCH',
      query: { slug: 'acme', gotrue_id: 'member-9' },
      body: { role_id: 2 },
    })
    await handler(req as any, res as any)
    expect(res._getStatusCode()).toBe(200)
    expect(emitPlatformEvent).not.toHaveBeenCalled()
  })

  it('does not emit when the removal itself fails', async () => {
    accounts.removeMember.mockRejectedValue(new Error('cannot remove'))
    const { req, res } = createMocks({
      method: 'DELETE',
      query: { slug: 'acme', gotrue_id: 'member-9' },
    })
    await handler(req as any, res as any)
    expect(emitPlatformEvent).not.toHaveBeenCalled()
  })
})
