import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api/apiWrapper', () => ({
  default: (req: unknown, res: unknown, handler: (req: unknown, res: unknown) => unknown) =>
    handler(req, res),
}))
vi.mock('@/lib/api/self-hosted/pg-tools', () => ({ PgToolError: class extends Error {} }))
vi.mock('@/lib/api/self-hosted/branching/branches', () => {
  class BranchError extends Error {
    constructor(
      public status: number,
      message: string,
      public details?: unknown
    ) {
      super(message)
    }
  }
  return {
    BranchError,
    getBranchRow: vi.fn(),
    previewMerge: vi.fn(),
    applyMerge: vi.fn(),
  }
})

import handler from '@/pages/api/platform/projects/[ref]/branches/[id]/merge'
import {
  applyMerge,
  BranchError,
  getBranchRow,
  previewMerge,
} from '@/lib/api/self-hosted/branching/branches'

function call(method: string, query: Record<string, unknown>, body?: unknown) {
  const res: any = { statusCode: 0, body: undefined, setHeader: vi.fn() }
  res.status = (code: number) => {
    res.statusCode = code
    return res
  }
  res.json = (value: unknown) => {
    res.body = value
    return res
  }
  return Promise.resolve(handler({ method, query, body } as any, res)).then(() => res)
}

const branch = { id: 'br_abc', project_ref: 'default', stack_ref: 'abc', kind: 'stack' }

describe('merge route', () => {
  beforeEach(() => {
    vi.mocked(getBranchRow).mockReset()
    vi.mocked(previewMerge).mockReset()
    vi.mocked(applyMerge).mockReset()
    vi.mocked(getBranchRow).mockResolvedValue(branch as any)
  })

  it('does not show a branch through another project', async () => {
    const res = await call('GET', { ref: 'shop', id: 'br_abc' })
    expect(res.statusCode).toBe(404)
    expect(previewMerge).not.toHaveBeenCalled()
  })

  it('previews with the direction and the choices that were sent', async () => {
    vi.mocked(previewMerge).mockResolvedValue({ plan: { steps: [] } } as any)
    const res = await call('GET', {
      ref: 'default',
      id: 'br_abc',
      direction: 'update',
      resolutions: JSON.stringify({ a: 'source', b: 'nonsense' }),
    })
    expect(res.statusCode).toBe(200)
    expect(previewMerge).toHaveBeenCalledWith('br_abc', {
      direction: 'update',
      resolutions: { a: 'source' },
    })
  })

  it('refuses to merge without the plan that was looked at', async () => {
    const res = await call('POST', { ref: 'default', id: 'br_abc' }, { confirmed: [] })
    expect(res.statusCode).toBe(400)
    expect(applyMerge).not.toHaveBeenCalled()
  })

  it('passes on which steps still need a yes', async () => {
    vi.mocked(applyMerge).mockRejectedValue(
      new BranchError(409, 'These changes delete data', { unconfirmed: ['drop:x'] })
    )
    const res = await call(
      'POST',
      { ref: 'default', id: 'br_abc' },
      { hash: 'h1', confirmed: ['drop:y', 7] }
    )
    expect(applyMerge).toHaveBeenCalledWith('br_abc', {
      direction: 'merge',
      hash: 'h1',
      confirmed: ['drop:y'],
      resolutions: {},
    })
    expect(res.statusCode).toBe(409)
    expect(res.body.details).toEqual({ unconfirmed: ['drop:x'] })
  })

  it('answers 405 to other methods', async () => {
    const res = await call('DELETE', { ref: 'default', id: 'br_abc' })
    expect(res.statusCode).toBe(405)
  })
})
