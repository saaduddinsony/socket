import { createMocks } from 'node-mocks-http'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { assistantRoute } from './assistant-route'

const state = vi.hoisted(() => ({ roles: {} as Record<string, number> }))
vi.mock('@/lib/constants', async (original) => ({ ...(await original<any>()), IS_PLATFORM: false }))
vi.mock('./team/request', () => ({
  requireCaller: vi.fn(async () => ({ id: 'person' })),
  roleForProject: vi.fn(async (_: string, ref: string) => state.roles[ref] ?? null),
  sendError: (res: any, error: any) =>
    res.status(error.status ?? 500).json({ error: { message: error.message } }),
}))
// Stands for the real one, which runs the handler on the database of `req.query.ref`
vi.mock('../apiWrapper', () => ({
  default: (req: any, res: any, handler: any) => handler(req, res),
}))

const route = assistantRoute(async (req, res) => res.status(200).json({ on: req.query.ref }))
async function ask(body: any, query = {}) {
  const { req, res } = createMocks({ method: 'POST', body, query })
  await route(req as any, res as any)
  return { status: res._getStatusCode(), body: res._getJSONData() }
}

beforeEach(() => {
  state.roles = { shop: 3, default: 4 }
})

describe('an assistant', () => {
  it('works on the database of the project it is asked about', async () => {
    expect(await ask({ projectRef: 'shop' })).toEqual({ status: 200, body: { on: 'shop' } })
    expect((await ask({ projectRef: 'default' })).body).toEqual({ on: 'default' })
    expect((await ask(JSON.stringify({ projectRef: 'shop' }))).body).toEqual({ on: 'shop' })
    expect((await ask({ projectRef: 'shop' }, { ref: 'clinic' })).body).toEqual({ on: 'shop' })
  })

  it('answers members of its organization only', async () => {
    expect((await ask({ projectRef: 'clinic' })).status).toBe(404)
    expect((await ask({ projectRef: 'clinic' }, { ref: 'shop' })).status).toBe(404)
  })

  it('needs a project', async () => {
    for (const body of [{}, { projectRef: ['shop'] }, { projectRef: '../x' }, 'no json']) {
      expect((await ask(body)).status, JSON.stringify(body)).toBe(400)
    }
  })
})
