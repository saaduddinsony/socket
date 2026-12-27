import { beforeEach, describe, expect, it, vi } from 'vitest'

import { getMigrations, MIGRATIONS_TABLE_EXISTS_SQL } from './migrations-query'

const executeSql = vi.fn()
vi.mock('@/data/sql/execute-sql-query', () => ({
  executeSql: (...args: unknown[]) => executeSql(...args),
}))

describe('getMigrations', () => {
  beforeEach(() => {
    executeSql.mockReset()
  })

  it('does not ask for the migrations table when the project has none', async () => {
    executeSql.mockResolvedValueOnce({ result: [{ present: false }] })

    await expect(getMigrations({ projectRef: 'default' })).resolves.toEqual([])
    expect(executeSql).toHaveBeenCalledTimes(1)
    expect(executeSql.mock.calls[0][0].sql).toBe(MIGRATIONS_TABLE_EXISTS_SQL)
  })

  it('returns the migrations when the table is there', async () => {
    const rows = [{ version: '20260101000000', name: 'first' }]
    executeSql
      .mockResolvedValueOnce({ result: [{ present: true }] })
      .mockResolvedValueOnce({ result: rows })

    await expect(getMigrations({ projectRef: 'default' })).resolves.toEqual(rows)
    expect(executeSql).toHaveBeenCalledTimes(2)
  })

  it('still answers with an empty list if the table disappears between the two queries', async () => {
    executeSql
      .mockResolvedValueOnce({ result: [{ present: true }] })
      .mockRejectedValueOnce(
        new Error('relation "supabase_migrations.schema_migrations" does not exist')
      )

    await expect(getMigrations({ projectRef: 'default' })).resolves.toEqual([])
  })
})
