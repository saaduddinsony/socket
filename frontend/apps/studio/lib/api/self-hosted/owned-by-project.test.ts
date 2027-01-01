// Things of a project that have a number or an ID of their own: storage gateways, workers,
// branches and copilot chats. Asked for through another project, each of them is "not found".

import { createMocks, type RequestMethod } from 'node-mocks-http'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { executeQuery } from './query'

vi.mock('./query', () => ({ executeQuery: vi.fn() }))
// As the real one does it: the project comes from the address of the request
vi.mock('../apiWrapper', async () => {
  const { defaultStack, runWithProjectStack } = await import('./project-stack')
  const wrap = (req: any, res: any, handler: any) =>
    runWithProjectStack({ ...defaultStack(), ref: req.query.ref }, () => handler(req, res))
  return { default: wrap, apiWrapper: wrap }
})
vi.mock('./team/request', async (original) => ({
  ...(await original<typeof import('./team/request')>()),
  requireCaller: vi.fn(async () => ({ id: 'member' })),
}))

const run = vi.mocked(executeQuery)
const fetched = vi.fn()
vi.stubGlobal('fetch', fetched)

const TABLES = /remote_storage_gateways|compute_nodes|copilot_(sessions|messages)|\.branches/
/** What the database would answer: a row only when it is asked for the project it belongs to */
const statements = () =>
  run.mock.calls.map(([options]) => options).filter(({ query }) => TABLES.test(query))

beforeEach(() => {
  run.mockReset()
  fetched.mockReset()
  run.mockImplementation(async ({ query, parameters }) => {
    const asked = parameters?.includes('shop')
    const row = {
      id: 1,
      project_ref: 'shop',
      endpoint_url: 'https://files.test',
      secret_key: 'secret',
    }
    return { data: (TABLES.test(query) && asked ? [row] : []) as any, error: undefined }
  })
})

type Case = [string, () => Promise<any>, RequestMethod, Record<string, string>, any?]
const cases: Case[] = [
  [
    'changing a gateway',
    () => import(`@/pages/api/v1/projects/[ref]/storage/gateways/[id]`),
    'PATCH',
    { id: '1' },
    { name: 'x' },
  ],
  [
    'deleting a gateway',
    () => import(`@/pages/api/v1/projects/[ref]/storage/gateways/[id]`),
    'DELETE',
    { id: '1' },
  ],
  [
    'the buckets of a gateway',
    () => import('@/pages/api/v1/projects/[ref]/storage/gateways/[id]/buckets'),
    'GET',
    { id: '1' },
  ],
  [
    'the files of a gateway',
    () => import('@/pages/api/v1/projects/[ref]/storage/gateways/[id]/files/index'),
    'GET',
    { id: '1', bucket: 'b' },
  ],
  [
    'deleting a file behind a gateway',
    () => import('@/pages/api/v1/projects/[ref]/storage/gateways/[id]/files/index'),
    'DELETE',
    { id: '1', bucket: 'b' },
    { key: 'k' },
  ],
  [
    'a link from a gateway',
    () => import('@/pages/api/v1/projects/[ref]/storage/gateways/[id]/presign'),
    'POST',
    { id: '1' },
    { bucket: 'b', key: 'k' },
  ],
  [
    'disconnecting a worker',
    () => import('@/pages/api/v1/projects/[ref]/compute/nodes/[id]'),
    'DELETE',
    { id: '1' },
  ],
  [
    'the address of a branch',
    () => import('@/pages/api/v1/projects/[ref]/branches/[id]/domain'),
    'PATCH',
    { id: 'b' },
    { custom_domain: 'x.example.com' },
  ],
  [
    'reading a chat',
    () =>
      import('@/pages/api/platform/project-api/[ref]/project-copilot/sessions/[sessionId]/messages'),
    'GET',
    { sessionId: 's' },
  ],
  [
    'writing in a chat',
    () =>
      import('@/pages/api/platform/project-api/[ref]/project-copilot/sessions/[sessionId]/chat'),
    'POST',
    { sessionId: 's' },
    { message: 'hi' },
  ],
  [
    'deleting a chat',
    () =>
      import('@/pages/api/platform/project-api/[ref]/project-copilot/sessions/[sessionId]/index'),
    'DELETE',
    { sessionId: 's' },
  ],
]

describe('through another project', () => {
  it.each(cases)('%s does nothing', async (_name, load, method, query, body) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { req, res } = createMocks({ method, query: { ref: 'clinic', ...query }, body })
    await (await load()).default(req as any, res as any)

    const answer = JSON.stringify(res._getData())
    expect(answer).not.toContain('secret')
    expect(answer).not.toContain('files.test')
    // Nothing was asked of the outside service either
    expect(fetched).not.toHaveBeenCalled()

    const asked = statements().filter(
      ({ query }) =>
        !/CREATE TABLE/.test(query) && !/socket_read_group|socket_grants|socket_guard/.test(query)
    )
    expect(asked.length).toBeGreaterThan(0)
    for (const { query, parameters } of asked) {
      expect(query).toMatch(/project_ref = \$\d/)
      expect(parameters).toContain('clinic')
    }
  })
})
