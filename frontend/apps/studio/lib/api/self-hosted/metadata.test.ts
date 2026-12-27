import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createSocketBranch,
  createSocketOrganization,
  getSocketOrganizationBySlug,
  InvalidOrganizationSlugError,
  OrganizationSlugTakenError,
  updateSocketOrganization,
  deleteSocketBranch,
  foreignSchemaGrants,
  getSocketBranches,
  InvalidProjectIdError,
  ProjectIdTakenError,
  projectAliases,
  resolveProjectRef,
  testSocketMySQLConnector,
  updateSocketProject,
  withPublicProjectId,
} from './metadata'
import { executeQuery } from './query'

vi.mock('./query', () => ({ executeQuery: vi.fn() }))

type Answer = { data?: unknown[]; error?: Error }
const answers: Record<string, Answer> = {}
const queries = () => vi.mocked(executeQuery).mock.calls.map(([{ query }]) => query)

describe('self-hosted metadata', () => {
  beforeEach(() => {
    for (const key of Object.keys(answers)) delete answers[key]
    vi.mocked(executeQuery).mockReset()
    vi.mocked(executeQuery).mockImplementation((async ({ query }: { query: string }) => {
      const match = Object.keys(answers).find((part) => query.includes(part))
      return { data: [], error: undefined, ...(match && answers[match]) }
    }) as unknown as typeof executeQuery)
  })

  const branch = {
    id: 'b1',
    project_ref: 'shop',
    name: 'dev',
    db_schema: 'branch_dev',
  }

  it('gives imported MySQL tables to the service role only, and takes them from app users', () => {
    const sql = foreignSchemaGrants('shop_mysql')
    expect(sql).toContain(
      'REVOKE ALL ON ALL TABLES IN SCHEMA "shop_mysql" FROM anon, authenticated;'
    )
    expect(sql).toContain('REVOKE ALL ON SCHEMA "shop_mysql" FROM anon, authenticated;')
    const grants = sql.split('\n').filter((line) => line.startsWith('GRANT'))
    expect(grants).toHaveLength(2)
    for (const line of grants) {
      expect(line).toMatch(/TO postgres, service_role;$/)
      expect(line).not.toMatch(/anon|authenticated/)
    }
  })

  it('drops the schema of a deleted branch', async () => {
    answers['is_default, db_schema'] = { data: [branch] }
    expect(await deleteSocketBranch('b1')).toBe(true)
    expect(queries()).toContain('DROP SCHEMA IF EXISTS "branch_dev" CASCADE;')
  })

  it('keeps the schema that a branch of another project uses too', async () => {
    answers['is_default, db_schema'] = { data: [branch] }
    answers['db_schema = $1 AND id <> $2'] = { data: [{ id: 'b2' }] }
    expect(await deleteSocketBranch('b1')).toBe(true)
    expect(queries().filter((query) => query.includes('DROP SCHEMA'))).toEqual([])
  })

  it('does not guess between branches of the same name', async () => {
    answers['is_default, db_schema'] = {
      data: [branch, { ...branch, id: 'b2', project_ref: 'blog' }],
    }
    await expect(deleteSocketBranch('dev')).rejects.toThrow('Several branches')
    expect(queries().filter((query) => /DROP|DELETE/.test(query))).toEqual([])
  })

  it('never looks among branches that have a database of their own', async () => {
    expect(await deleteSocketBranch('br_abc')).toBe(false)
    expect(queries().find((query) => query.includes('is_default, db_schema'))).toContain(
      "kind IS DISTINCT FROM 'stack'"
    )
    expect(queries().filter((query) => /DROP|DELETE/.test(query))).toEqual([])
  })

  it('lists both kinds of branch and says which is which', async () => {
    answers['FROM _socket_metadata.branches'] = {
      data: [
        { id: 'm', project_ref: 'default', name: 'main', is_default: true, db_schema: 'public' },
        { id: 'old', project_ref: 'default', name: 'dev', is_default: false, db_schema: 'b_dev' },
        {
          id: 'br_abc',
          project_ref: 'default',
          name: 'feature',
          is_default: false,
          kind: 'stack',
          stack_ref: 'abc',
          status_detail: 'Copying tables',
        },
      ],
    }
    const list = await getSocketBranches('default')
    expect(list.map((b: any) => [b.kind, b.project_ref])).toEqual([
      ['main', 'default'],
      ['schema', 'default-dev'],
      ['stack', 'abc'],
    ])
    expect((list[2] as any).api_url).toMatch(/\/projects\/abc$/)
    expect((list[2] as any).status_detail).toBe('Copying tables')
  })

  describe('project IDs', () => {
    const row = {
      id: 7,
      ref: 'abcdefghij',
      name: 'Shop',
      organization_id: 1,
      cloud_provider: 'localhost',
      status: 'ACTIVE_HEALTHY',
      region: 'local',
      inserted_at: '2026-01-01',
      slug: 'my-shop',
      previous_slugs: ['old-shop'],
    }
    const updates = () =>
      vi
        .mocked(executeQuery)
        .mock.calls.map(([options]) => options)
        .filter(({ query }) => query.includes('UPDATE _socket_metadata.projects p'))

    it('shows the dashboard the ID people chose and keeps the internal one beside it', () => {
      expect(withPublicProjectId(row)).toMatchObject({
        ref: 'my-shop',
        internal_ref: 'abcdefghij',
        previous_refs: ['old-shop'],
      })
      const untouched = { ...row, slug: null, previous_slugs: [] }
      expect(withPublicProjectId(untouched)).toMatchObject({
        ref: 'abcdefghij',
        internal_ref: 'abcdefghij',
        previous_refs: [],
      })
      expect(projectAliases(row)).toEqual(['my-shop', 'old-shop'])
      expect(projectAliases({ ref: 'default', slug: null, previous_slugs: null })).toEqual([])
    })

    it('finds a project by its ID, an earlier ID or its internal ID', async () => {
      answers['ORDER BY (ref = $1) DESC'] = { data: [{ ref: 'abcdefghij' }] }
      expect(await resolveProjectRef('my-shop-lookup')).toBe('abcdefghij')
      // The second time is answered from memory
      const before = vi.mocked(executeQuery).mock.calls.length
      expect(await resolveProjectRef('my-shop-lookup')).toBe('abcdefghij')
      expect(vi.mocked(executeQuery).mock.calls.length).toBe(before)
    })

    it('hands back an ID nobody has, and never looks up the default project', async () => {
      expect(await resolveProjectRef('nobody-has-this')).toBe('nobody-has-this')
      const before = vi.mocked(executeQuery).mock.calls.length
      expect(await resolveProjectRef('default')).toBe('default')
      expect(vi.mocked(executeQuery).mock.calls.length).toBe(before)
    })

    it('changes only the ID people see: the internal one is what the row is found by', async () => {
      answers['UPDATE _socket_metadata.projects p'] = {
        data: [{ ...row, slug: 'store' }],
      }
      const updated = await updateSocketProject('abcdefghij', {
        name: 'Store',
        slug: ' store ',
      })
      expect(updated.ref).toBe('abcdefghij')
      const [update] = updates()
      expect(update.parameters?.slice(0, 3)).toEqual(['Store', 'abcdefghij', 'store'])
      // The ID it had is kept, and an ID of another project is never taken over
      expect(update.query).toContain('array_append(p.previous_slugs, p.slug)')
      expect(update.query).toContain('NOT EXISTS')
      expect(update.query.split('WHERE p.ref')[0]).not.toMatch(/\bref\s*=/)
    })

    it('goes back to the internal ID when that is asked for', async () => {
      answers['UPDATE _socket_metadata.projects p'] = {
        data: [{ ...row, slug: null }],
      }
      await updateSocketProject('default', { slug: 'default' })
      expect(updates()[0].parameters?.slice(0, 3)).toEqual([null, 'default', null])
    })

    it('refuses an ID that is malformed or a word of Socket, before touching anything', async () => {
      for (const slug of ['My Shop', 'a', 'new', 'default', '../x', 'shop/', 'a--b']) {
        await expect(updateSocketProject('abcdefghij', { slug })).rejects.toBeInstanceOf(
          InvalidProjectIdError
        )
      }
      expect(updates()).toEqual([])
    })

    it('refuses an ID another project has or had', async () => {
      answers['ref IS DISTINCT FROM $2::text'] = {
        data: [{ ref: 'otherproject' }],
      }
      await expect(updateSocketProject('abcdefghij', { slug: 'taken' })).rejects.toBeInstanceOf(
        ProjectIdTakenError
      )
    })

    it('leaves the ID alone when only the name is sent', async () => {
      answers['SET name = COALESCE($1, name)'] = { data: [row] }
      await updateSocketProject('abcdefghij', { name: 'Shop 2' })
      expect(updates()).toEqual([])
    })

    it('does not let a branch take an address a project answers to', async () => {
      answers['WHERE slug = $1 OR $1 = ANY(previous_slugs)'] = {
        data: [{ ref: 'abcdefghij' }],
      }
      await expect(
        createSocketBranch({ projectRef: 'default', branchName: 'dev' })
      ).rejects.toThrow(/Give the branch another name/)
      expect(queries().some((query) => query.includes('CREATE SCHEMA'))).toBe(false)
    })
  })

  describe('organization slugs', () => {
    const organization = {
      id: 2,
      name: 'Acme',
      slug: 'acme',
      previous_slugs: ['acme-shop'],
      billing_email: 'admin@socket.dev',
      plan_id: 'enterprise',
    }

    it('finds an organization by a slug it had before', async () => {
      answers['FROM _socket_metadata.organizations WHERE'] = { data: [organization] }
      const found = await getSocketOrganizationBySlug('acme-shop')
      expect(found).toMatchObject({ slug: 'acme', previous_slugs: ['acme-shop'] })
      expect(queries().find((query) => query.includes('WHERE'))).toContain(
        '$1 = ANY(previous_slugs)'
      )
    })

    it('keeps the old slug when an organization gets a new one', async () => {
      answers['UPDATE _socket_metadata.organizations'] = {
        data: [{ ...organization, slug: 'acme-group', previous_slugs: ['acme-shop', 'acme'] }],
      }
      const updated = await updateSocketOrganization('acme', { slug: 'acme-group' })
      expect(updated).toMatchObject({ slug: 'acme-group', previous_slugs: ['acme-shop', 'acme'] })
      const update = queries().find((query) => query.includes('UPDATE'))
      expect(update).toContain('array_append(')
      expect(update).toContain('previous_slugs')
    })

    it('refuses a slug another organization has or had', async () => {
      answers['AS current'] = { data: [{ id: 1, current: false }] }
      await expect(updateSocketOrganization('acme', { slug: 'first-team' })).rejects.toThrow(
        OrganizationSlugTakenError
      )
      expect(queries().filter((query) => query.includes('UPDATE'))).toEqual([])
    })

    it('creates an organization with the slug that was asked for, or refuses', async () => {
      answers['INSERT INTO _socket_metadata.organizations (name, slug'] = {
        data: [{ ...organization, slug: 'blue-harbor', previous_slugs: [] }],
      }
      expect(
        await createSocketOrganization({ name: 'Blue Harbor', slug: 'blue-harbor' })
      ).toMatchObject({ slug: 'blue-harbor' })

      await expect(createSocketOrganization({ name: 'Bad', slug: 'Bad Slug' })).rejects.toThrow(
        InvalidOrganizationSlugError
      )
      await expect(createSocketOrganization({ name: 'First', slug: 'default' })).rejects.toThrow(
        OrganizationSlugTakenError
      )
      answers['organizations WHERE (slug = $1'] = { data: [{ id: 1 }] }
      await expect(createSocketOrganization({ name: 'Acme', slug: 'acme-shop' })).rejects.toThrow(
        OrganizationSlugTakenError
      )
    })
  })

  it('does not call a MySQL connection successful when it was never made', async () => {
    const connector = {
      host: 'db',
      database_name: 'shop',
      username: 'u',
      password: 'p',
    }
    expect(await testSocketMySQLConnector(connector)).toMatchObject({
      success: false,
      message: expect.stringContaining('mysql_fdw'),
    })
    answers['pg_available_extensions'] = { data: [{ name: 'mysql_fdw' }] }
    answers['IMPORT FOREIGN SCHEMA'] = { error: new Error('Access denied') }
    expect(await testSocketMySQLConnector(connector)).toMatchObject({
      success: false,
      message: 'Access denied',
    })
  })
})
