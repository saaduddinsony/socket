import { createMocks } from 'node-mocks-http'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { withoutArguments, withoutSql, WITHHELD } from './withheld'

const state = vi.hoisted(() => ({ role: 4 as number | null }))
vi.mock('./request', () => ({ requestRole: () => state.role }))
vi.mock('@/lib/api/apiWrapper', () => ({
  default: (req: any, res: any, handler: any) => handler(req, res),
}))

const webhook = {
  name: 'orders',
  table: 'orders',
  function_schema: 'supabase_functions',
  function_name: 'http_request',
  function_args: [
    'https://example.com/hook/abc',
    'POST',
    '{"Authorization":"Bearer x"}',
    '{}',
    '1000',
  ],
}
vi.mock('@/data/fetchers', () => ({ fetchGet: vi.fn(async () => [webhook]) }))
vi.mock('@/lib/api/self-hosted/util', () => ({ pgMetaHeaders: () => ({}) }))
vi.mock('@/lib/api/self-hosted/query', () => ({ executeQuery: vi.fn() }))
vi.mock('@/lib/api/self-hosted/sessions', () => ({
  getSessions: vi.fn(async () => ({
    connections: { total: 2 },
    sessions: [
      { pid: 1, query: `select 'a value'` },
      { pid: 2, query: '' },
    ],
  })),
}))
vi.mock('@/lib/api/self-hosted/project-stack', () => ({ currentStack: () => ({}) }))
vi.mock('@/lib/api/self-hosted/log-store', () => ({
  logsStatus: vi.fn(async () => ({ available: true })),
  queryLogChart: vi.fn(async () => ({ step: 60, buckets: [] })),
  queryLogServices: vi.fn(async () => ['db']),
}))

const routes = {
  triggers: () => import('@/pages/api/platform/pg-meta/[ref]/triggers'),
  stats: () => import('@/pages/api/platform/database/[ref]/observability-stats'),
  chart: () => import('@/pages/api/platform/projects/[ref]/logs/chart'),
}
async function get(route: keyof typeof routes, query: Record<string, string> = {}) {
  const { req, res } = createMocks({ method: 'GET', query: { ref: 'shop', ...query } })
  await (await routes[route]()).default(req as any, res as any)
  return { status: res._getStatusCode(), body: res._getJSONData() }
}

beforeEach(() => {
  state.role = 4
})

describe('what is left out for people who may not run SQL', () => {
  it('the arguments of a trigger, but for the method of a webhook', async () => {
    const [seen] = (await get('triggers')).body
    expect(seen.name).toBe('orders')
    expect(seen.function_args).toEqual([WITHHELD, 'POST', WITHHELD, WITHHELD, WITHHELD])
    const other = { ...webhook, function_schema: 'public', function_args: ['a', 'POST'] }
    expect(withoutArguments([other])[0].function_args).toEqual([WITHHELD, WITHHELD])
    const odd = { ...webhook, function_args: ['a', 'a key', 'b'] }
    expect(withoutArguments([odd])[0].function_args).toEqual([WITHHELD, WITHHELD, WITHHELD])
  })

  it('the text of running queries', async () => {
    const { body } = await get('stats', { section: 'connections' })
    expect(body.connections.total).toBe(2)
    expect(body.sessions.map((session: any) => session.query)).toEqual([WITHHELD, ''])
  })

  it('counting the log lines that hold a word', async () => {
    expect((await get('chart')).status).toBe(200)
    expect((await get('chart', { search: ' ' })).status).toBe(200)
    expect((await get('chart', { search: 'a' })).status).toBe(403)
  })

  it('passes an error object straight through instead of throwing', () => {
    const err = { error: { message: 'boom' } } as any
    expect(withoutArguments(err)).toBe(err)
    expect(withoutSql(err)).toBe(err)
  })

  it('the SQL of saved queries in a list', () => {
    expect(withoutSql([{ name: 'a', content: { sql: 'select 1' } }])).toEqual([{ name: 'a' }])
  })
})

describe('a developer and above', () => {
  it.each([1, 2, 3])('role %i sees all of it', async (role) => {
    state.role = role
    expect((await get('triggers')).body).toEqual([webhook])
    const { body } = await get('stats', { section: 'connections' })
    expect(body.sessions[0].query).toBe(`select 'a value'`)
    expect((await get('chart', { search: 'a' })).status).toBe(200)
  })
})

it('a request without a known role is treated like the lowest one', async () => {
  state.role = null
  expect(JSON.stringify((await get('triggers')).body)).not.toContain('Bearer')
})
