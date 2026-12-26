import type { NextApiRequest, NextApiResponse } from 'next'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import apiWrapper from './apiWrapper'
import { getProjectStack, ProjectRemovedError } from './self-hosted/metadata'
import { currentStack, type ProjectStack } from './self-hosted/project-stack'

vi.mock('@/lib/constants', () => ({ IS_PLATFORM: false, API_URL: '' }))

vi.mock('./self-hosted/metadata', () => {
  class ProjectRemovedError extends Error {
    constructor() {
      super('Project not found')
    }
  }
  return { ProjectRemovedError, getProjectStack: vi.fn() }
})

const response = () =>
  ({
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  }) as unknown as NextApiResponse

describe('apiWrapper on a self-hosted server', () => {
  beforeEach(() => vi.clearAllMocks())

  it('runs the handler against the stack of the project in the address', async () => {
    const stack = { kind: 'stack', ref: 'abcdefghij' } as ProjectStack
    vi.mocked(getProjectStack).mockResolvedValue(stack)
    let seen: ProjectStack | undefined

    const req = { query: { ref: 'abcdefghij' } } as unknown as NextApiRequest
    await apiWrapper(req, response(), async () => {
      seen = currentStack()
    })

    expect(getProjectStack).toHaveBeenCalledWith('abcdefghij')
    expect(seen).toBe(stack)
  })

  it('leaves the default project on the default stack without a lookup', async () => {
    let kind = ''
    const req = { query: { ref: 'default' } } as unknown as NextApiRequest
    await apiWrapper(req, response(), async () => {
      kind = currentStack().kind
    })

    expect(getProjectStack).not.toHaveBeenCalled()
    expect(kind).toBe('default')
  })

  it('answers 404 for a deleted project and never runs the handler', async () => {
    vi.mocked(getProjectStack).mockRejectedValue(new ProjectRemovedError())
    const handler = vi.fn()
    const res = response()

    const req = { query: { ref: 'abcdefghij' } } as unknown as NextApiRequest
    await apiWrapper(req, res, handler)

    expect(handler).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(404)
    expect(res.json).toHaveBeenCalledWith({ error: { message: 'Project not found' } })
  })
})
