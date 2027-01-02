import { createMocks } from 'node-mocks-http'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const callerFromRequest = vi.hoisted(() => vi.fn())
const roleForProject = vi.hoisted(() => vi.fn())
vi.mock('./team/request', () => ({ callerFromRequest, roleForProject }))

import { deciderFromRequest } from './workflow-approvals'

describe('who answers an approval', () => {
  beforeEach(() => vi.resetAllMocks())
  const ask = () => deciderFromRequest(createMocks({ method: 'POST' }).req as never, 'default')

  // The proxy keeps the session cookie to itself, so it must not be needed here
  it('is the person the proxy names, with their role of this moment', async () => {
    callerFromRequest.mockResolvedValue({ id: 'u-1' })
    roleForProject.mockResolvedValue(2)
    expect(await ask()).toEqual({
      ok: true,
      decider: { user_id: 'u-1', roles: ['Administrator'] },
    })
  })

  it('has no role to answer with once it was taken away', async () => {
    callerFromRequest.mockResolvedValue({ id: 'u-1' })
    roleForProject.mockResolvedValue(null)
    expect(await ask()).toEqual({ ok: true, decider: { user_id: 'u-1', roles: [] } })
  })

  it('is nobody without a sign-in, or while the members cannot be read', async () => {
    callerFromRequest.mockResolvedValue(null)
    expect(await ask()).toMatchObject({ ok: false, status: 401 })
    callerFromRequest.mockRejectedValue(new Error('down'))
    expect(await ask()).toMatchObject({ ok: false, status: 503 })
  })
})
