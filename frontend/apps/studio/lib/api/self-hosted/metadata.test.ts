import { beforeEach, describe, expect, it, vi } from 'vitest'

import { deleteSocketBranch, getSocketBranches, testSocketMySQLConnector } from './metadata'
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

  const branch = { id: 'b1', project_ref: 'shop', name: 'dev', db_schema: 'branch_dev' }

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

  it('does not call a MySQL connection successful when it was never made', async () => {
    const connector = { host: 'db', database_name: 'shop', username: 'u', password: 'p' }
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
