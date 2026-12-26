import { createMocks, type RequestMethod } from 'node-mocks-http'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import handler from '@/pages/api/platform/organizations/[slug]/index'

const { executeQuery } = vi.hoisted(() => ({ executeQuery: vi.fn() }))
vi.mock('@/lib/api/self-hosted/query', () => ({ executeQuery }))

type Row = Record<string, unknown>
let projects: Row[]
let failingQuery: RegExp | undefined

const org = { id: 2, name: 'Acme', slug: 'acme', billing_email: 'a@b.co', plan_id: 'enterprise' }

const queries = () => executeQuery.mock.calls.map(([{ query }]) => query as string)

const send = async (method: RequestMethod, body?: Row, slug = 'acme') => {
  const { req, res } = createMocks({ method, query: { slug }, body })
  await handler(req, res)
  return { status: res._getStatusCode(), body: JSON.parse(res._getData()) }
}

describe('/api/platform/organizations/[slug]', () => {
  beforeEach(() => {
    projects = []
    failingQuery = undefined
    executeQuery.mockReset()
    executeQuery.mockImplementation(async ({ query, parameters = [] }) => {
      if (failingQuery?.test(query)) return { error: new Error('query failed') }
      if (/UPDATE _socket_metadata.organizations/.test(query)) {
        const [name, , slug] = parameters
        return { data: slug === org.slug ? [{ ...org, name: name ?? org.name }] : [] }
      }
      if (/SELECT id FROM _socket_metadata.organizations/.test(query)) {
        return { data: parameters[0] === org.slug ? [{ id: org.id }] : [] }
      }
      if (/SELECT ref FROM _socket_metadata.projects/.test(query)) return { data: projects }
      if (/FROM _socket_metadata.projects\s+WHERE ref/.test(query)) {
        return { data: projects.filter((project) => project.ref === parameters[0]) }
      }
      return { data: [] }
    })
  })

  it('renames an organization', async () => {
    const { status, body } = await send('PATCH', { name: ' Murgi Farm ' })
    expect(status).toBe(200)
    expect(body).toMatchObject({ slug: 'acme', name: 'Murgi Farm' })
  })

  it('rejects an empty name and an unknown organization', async () => {
    expect((await send('PATCH', { name: '  ' })).status).toBe(400)
    expect((await send('PATCH', { name: 'x' }, 'nope')).status).toBe(404)
  })

  it('deletes an organization with its projects and their schemas', async () => {
    projects = [
      {
        ref: 'shop',
        db_schema: 'project_shop',
        jwt_secret: 'x',
        anon_key: 'x',
        service_role_key: 'x',
      },
    ]
    expect((await send('DELETE')).status).toBe(200)
    expect(queries().some((q) => q.includes('DROP SCHEMA IF EXISTS "project_shop"'))).toBe(true)
    expect(queries().some((q) => q.includes('DELETE FROM _socket_metadata.organizations'))).toBe(
      true
    )
  })

  it('refuses to delete the organization that holds the default project', async () => {
    projects = [{ ref: 'default' }, { ref: 'shop' }]
    expect((await send('DELETE')).status).toBe(409)
    expect(queries().some((q) => /DROP SCHEMA|DELETE FROM/.test(q))).toBe(false)
  })

  it.each([/SELECT ref FROM/, /DROP SCHEMA/])(
    'keeps the organization when %s fails',
    async (query) => {
      projects = [
        {
          ref: 'shop',
          db_schema: 'project_shop',
          jwt_secret: 'x',
          anon_key: 'x',
          service_role_key: 'x',
        },
      ]
      failingQuery = query
      expect((await send('DELETE')).status).toBe(500)
      expect(queries().some((q) => q.includes('DELETE FROM'))).toBe(false)
    }
  )
})
