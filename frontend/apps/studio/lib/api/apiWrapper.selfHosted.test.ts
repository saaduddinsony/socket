import type { NextApiRequest, NextApiResponse } from 'next'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import apiWrapper from './apiWrapper'
import {
  getProjectStack,
  isProjectStackPaused,
  ProjectRemovedError,
  resolveProjectRef,
} from './self-hosted/metadata'
import { currentStack, type ProjectStack } from './self-hosted/project-stack'

vi.mock('@/lib/constants', () => ({ IS_PLATFORM: false, API_URL: '' }))

vi.mock('./self-hosted/metadata', () => {
  class ProjectRemovedError extends Error {
    constructor() {
      super('Project not found')
    }
  }
  return {
    ProjectRemovedError,
    getProjectStack: vi.fn(),
    isProjectStackPaused: vi.fn(() => false),
    resolveProjectRef: vi.fn(),
  }
})

const response = () =>
  ({
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  }) as unknown as NextApiResponse

describe('apiWrapper on a self-hosted server', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(resolveProjectRef).mockImplementation(async (id) => id)
  })

  it('hands the handler the internal ID, whatever ID the address carries', async () => {
    const stack = { kind: 'stack', ref: 'abcdefghij' } as ProjectStack
    vi.mocked(getProjectStack).mockResolvedValue(stack)
    vi.mocked(resolveProjectRef).mockImplementation(async (id) =>
      id === 'my-shop' || id === 'old-shop' ? 'abcdefghij' : id
    )

    for (const id of ['my-shop', 'old-shop', 'abcdefghij']) {
      let seen: unknown
      const req = { query: { ref: id } } as unknown as NextApiRequest
      await apiWrapper(req, response(), async (request) => {
        seen = [request.query.ref, currentStack()]
      })
      expect(seen).toEqual(['abcdefghij', stack])
    }
    expect(getProjectStack).toHaveBeenCalledTimes(3)
    expect(getProjectStack).toHaveBeenCalledWith('abcdefghij')
  })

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
    expect(resolveProjectRef).not.toHaveBeenCalled()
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
    expect(res.json).toHaveBeenCalledWith({
      error: { message: 'Project not found' },
    })
  })

  it('answers 503 for the data of a paused project, and still lets it be resumed', async () => {
    vi.mocked(getProjectStack).mockResolvedValue({
      kind: 'stack',
      ref: 'abcdefghij',
    } as ProjectStack)
    vi.mocked(isProjectStackPaused).mockReturnValue(true)
    const handler = vi.fn()

    const res = response()
    const data = {
      query: { ref: 'abcdefghij' },
      url: '/api/platform/pg-meta/abcdefghij/query',
    }
    await apiWrapper(data as unknown as NextApiRequest, res, handler)
    expect(handler).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(503)
    expect(res.json).toHaveBeenCalledWith({
      message: 'This project is paused',
      error: { message: 'This project is paused' },
    })

    for (const url of [
      '/api/platform/projects/abcdefghij',
      '/api/platform/projects/abcdefghij/restore',
      '/api/platform/projects/abcdefghij/status?x=1',
      '/api/platform/props/project/abcdefghij/api',
      '/api/v1/projects/abcdefghij/branches',
    ]) {
      handler.mockClear()
      const request = { query: { ref: 'abcdefghij' }, url }
      await apiWrapper(request as unknown as NextApiRequest, response(), handler)
      expect(handler, url).toHaveBeenCalledTimes(1)
    }
  })
})
