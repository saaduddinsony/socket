import { createMocks, type RequestMethod } from 'node-mocks-http'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import handler from '@/pages/api/platform/organizations/[slug]/index'

const { executeQuery } = vi.hoisted(() => ({ executeQuery: vi.fn() }))
vi.mock('@/lib/api/self-hosted/query', () => ({ executeQuery }))

type Row = Record<string, unknown>
let projects: Row[]
let failingQuery: RegExp | undefined

const org = { id: 2, name: 'Acme', slug: 'acme', billing_email: 'a@b.co', plan_id: 'enterprise' }

const first = { ...org, id: 1, name: 'First', slug: 'main' }
const aliases = ['default-org-slug', 'default']
// Mirrors the SQL: a slug matches its organization, and the default slug also matches the first one.
const find = (slug: unknown) =>
  [org, first].find((row) => row.slug === slug) ??
  (aliases.includes(slug as string) ? first : undefined)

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
        const [name, , slug, newSlug] = parameters
        const row = find(slug)
        return { data: row ? [{ ...row, name: name ?? row.name, slug: newSlug ?? row.slug }] : [] }
      }
      // Is the wanted slug already in use, and if so by the organization being changed?
      if (/AS current/.test(query)) {
        const [wanted, current] = parameters
        const row = find(wanted)
        return { data: row ? [{ id: row.id, current: row.id === find(current)?.id }] : [] }
      }
      if (/SELECT id FROM _socket_metadata.organizations/.test(query)) {
        const row = find(parameters[0])
        return { data: row ? [{ id: row.id }] : [] }
      }
      if (/SELECT ref FROM _socket_metadata.projects/.test(query)) return { data: projects }
      if (/FROM _socket_metadata.projects\s+WHERE ref/.test(query)) {
        return { data: projects.filter((project) => project.ref === parameters[0]) }
      }
      return { data: [] }
    })
  })

  it('renames an organization', async () => {
    const { status, body } = await send('PATCH', { name: ' Acme Foods ' })
    expect(status).toBe(200)
    expect(body).toMatchObject({ slug: 'acme', name: 'Acme Foods' })
  })

  it('rejects an empty name and an unknown organization', async () => {
    expect((await send('PATCH', { name: '  ' })).status).toBe(400)
    expect((await send('PATCH', { name: 'x' }, 'nope')).status).toBe(404)
  })

  it('changes the slug', async () => {
    const { status, body } = await send('PATCH', { slug: 'acme-foods' })
    expect(status).toBe(200)
    expect(body).toMatchObject({ slug: 'acme-foods', name: 'Acme' })
  })

  it('keeps the slug when only the name is sent', async () => {
    await send('PATCH', { name: 'Acme Foods' })
    const update = executeQuery.mock.calls.find(([{ query }]) => /UPDATE/.test(query))
    expect(update?.[0].parameters[3]).toBeNull()
  })

  it.each(['ab', 'Acme', 'acme foods', 'acme--foods', '-acme', 'acme_foods', 'a'.repeat(64)])(
    'rejects the slug %s',
    async (slug) => {
      expect((await send('PATCH', { slug })).status).toBe(400)
      expect(queries().some((q) => /UPDATE/.test(q))).toBe(false)
    }
  )

  it('rejects a slug that another organization uses', async () => {
    expect((await send('PATCH', { slug: 'main' })).status).toBe(409)
    expect(queries().some((q) => /UPDATE/.test(q))).toBe(false)
  })

  it('keeps the default slug reserved for the first organization', async () => {
    expect((await send('PATCH', { slug: 'default-org-slug' })).status).toBe(409)
    expect((await send('PATCH', { slug: 'default-org-slug' }, 'main')).status).toBe(200)
  })

  it('still finds the first organization by the default slug after it was changed', async () => {
    const { status, body } = await send('PATCH', { name: 'Renamed' }, 'default-org-slug')
    expect(status).toBe(200)
    expect(body).toMatchObject({ id: 1, slug: 'main', name: 'Renamed' })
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
