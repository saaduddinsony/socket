import { beforeEach, describe, expect, it, vi } from 'vitest'

import { deleteSocketBranch, foreignSchemaGrants, testSocketMySQLConnector } from './metadata'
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
