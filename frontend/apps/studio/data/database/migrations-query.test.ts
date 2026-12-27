import { beforeEach, describe, expect, it, vi } from 'vitest'

import { getMigrations } from './migrations-query'

const executeSql = vi.fn()
vi.mock('@/data/sql/execute-sql-query', () => ({
  executeSql: (...args: unknown[]) => executeSql(...args),
}))

describe('getMigrations', () => {
  beforeEach(() => executeSql.mockReset())

  it('returns no migrations without querying a table that does not exist', async () => {
    executeSql.mockResolvedValueOnce({ result: [{ exists: false }] })

    await expect(getMigrations({ projectRef: 'default' })).resolves.toEqual([])
    expect(executeSql).toHaveBeenCalledTimes(1)
  })

  it('reads the migrations once the table exists', async () => {
    executeSql
      .mockResolvedValueOnce({ result: [{ exists: true }] })
      .mockResolvedValueOnce({ result: [{ version: '20260101000000', name: 'init' }] })

    await expect(getMigrations({ projectRef: 'default' })).resolves.toEqual([
      { version: '20260101000000', name: 'init' },
    ])
    expect(executeSql).toHaveBeenCalledTimes(2)
  })

  it('still treats a missing table as no migrations if the check is skipped', async () => {
    executeSql
      .mockResolvedValueOnce({ result: [] })
      .mockRejectedValueOnce(
        new Error('relation "supabase_migrations.schema_migrations" does not exist')
      )

    await expect(getMigrations({ projectRef: 'default' })).resolves.toEqual([])
  })
})
