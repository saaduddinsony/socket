import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createNotebook,
  getNotebook,
  parseNotebookInput,
  runCell,
  updateNotebook,
  withRowLimit,
} from './notebooks'
import { cellsFromAnswer } from './notebooks-ask'
import { executeProjectSql } from './project-role'
import { executeQuery } from './query'
import { executeReadOnlySql } from './read-only-sql'
import { PgMetaDatabaseError } from './types'
import { newSqlCell } from '@/lib/notebooks/notebook'

vi.mock('./metadata', () => ({ ensureMetadataSchema: vi.fn() }))
vi.mock('./query', () => ({ executeQuery: vi.fn() }))
// Both paths delegate to the executeQuery mock so the row-limit and result handling still run;
// the spies let a test check which path a cell took (reader vs owner).
vi.mock('./project-role', async () => ({
  executeProjectSql: vi.fn(async (o: any) => (await import('./query')).executeQuery(o)),
}))
vi.mock('./read-only-sql', async () => ({
  executeReadOnlySql: vi.fn(async ({ caller, ...o }: any) => (await import('./query')).executeQuery(o)),
}))

const query = vi.mocked(executeQuery)
const ID = '11111111-1111-4111-8111-111111111111'
const row = {
  id: ID,
  name: 'N',
  description: '',
  content: [],
  version: 2,
  created_at: '2026-12-01 09:30:00.123456+00',
  updated_at: '2026-12-01 09:30:00+00',
}
/** Answers each query by what is in it */
const answer = (rules: [RegExp, unknown[]][]) =>
  query.mockImplementation(async ({ query: text }) => ({
    data: (rules.find(([pattern]) => pattern.test(text))?.[1] ?? []) as any,
    error: undefined,
  }))

beforeEach(() => {
  query.mockReset()
  vi.mocked(executeProjectSql).mockClear()
  vi.mocked(executeReadOnlySql).mockClear()
  answer([])
})

describe('storing notebooks', () => {
  it('keeps values out of the SQL text', async () => {
    answer([[/INSERT/, [row]]])
    await createNotebook('ref', { name: "a'; drop table x; --" })
    const insert = query.mock.calls.map(([options]) => options).find((o) => /INSERT/.test(o.query))!
    expect(insert.query).not.toContain('drop table')
    expect(insert.parameters).toEqual(['ref', "a'; drop table x; --", '', '[]'])
  })

  it('gives times every browser reads', async () => {
    answer([[/SELECT/, [row]]])
    expect(await getNotebook('ref', ID)).toMatchObject({
      created_at: '2026-12-01T09:30:00.123Z',
      updated_at: '2026-12-01T09:30:00.000Z',
      cells: [],
    })
  })

  it('tells a notebook that changed from one that is gone', async () => {
    answer([[/SELECT/, [row]]])
    await expect(updateNotebook('ref', ID, { name: 'x' }, 1)).rejects.toMatchObject({ status: 409 })
    answer([])
    await expect(updateNotebook('ref', ID, { name: 'x' }, 1)).rejects.toMatchObject({ status: 404 })
    await expect(updateNotebook('ref', ID, { name: 'x' }, '1')).rejects.toMatchObject({
      status: 400,
    })
    await expect(getNotebook('ref', "1' or true")).rejects.toMatchObject({ status: 404 })
  })

  it('checks what it is sent', () => {
    expect(parseNotebookInput({ name: ' A ', other: 1 })).toEqual({ name: 'A' })
    expect(() => parseNotebookInput({ name: '' })).toThrow('Give the notebook a name')
    expect(() => parseNotebookInput({ cells: [{ id: 'a', type: 'html', source: '' }] })).toThrow()
    const big = Array.from({ length: 6 }, () => newSqlCell('x'.repeat(190_000)))
    expect(() => parseNotebookInput({ cells: big })).toThrow(/1 MB/)
  })
})

describe('running a query', () => {
  it('runs read-only cells through the scoped reader and change cells as the owner', async () => {
    await runCell('select 1', false)
    expect(vi.mocked(executeReadOnlySql)).toHaveBeenCalledWith(
      expect.objectContaining({ caller: 'notebook' })
    )
    expect(vi.mocked(executeProjectSql)).not.toHaveBeenCalled()
    await runCell('select 1', true)
    expect(vi.mocked(executeProjectSql)).toHaveBeenCalledWith(
      expect.objectContaining({ readOnly: false })
    )
  })

  it('cuts off a long answer and says so', async () => {
    query.mockResolvedValue({ data: Array(1001).fill({ n: 1 }), error: undefined })
    const result = await runCell('select n from x', false)
    expect(result.rows).toHaveLength(1000)
    expect(result.truncated).toBe(true)
  })

  it('passes on what the database says, and explains when it says nothing', async () => {
    const refused = new PgMetaDatabaseError('no', '42501', 400, 'ERROR: no')
    query.mockResolvedValue({ data: undefined, error: refused })
    await expect(runCell('select 1', false)).rejects.toBe(refused)
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    query.mockResolvedValue({ data: undefined, error: new Error('[{"expected":"string"}]') })
    await expect(runCell('select 1', false)).rejects.toThrow('The database did not answer')
    log.mockRestore()
  })

  it.each([
    ['select * from x', 'select * from x\nlimit 5'],
    ['  select 1;  ', 'select 1\nlimit 5'],
  ])('limits %s', (sql, limited) => expect(withRowLimit(sql, 5)).toBe(limited))

  it.each([
    'select * from x limit 10',
    'select 1; select 2',
    'select 1 -- why',
    'select * into y from x',
    'select * from x for update',
    'with a as (select 1) select * from a',
    'delete from x',
  ])('leaves %s as it is', (sql) => expect(withRowLimit(sql, 5)).toBe(sql))
})

describe('the answer to a question', () => {
  it('keeps what holds together', () => {
    const cells = cellsFromAnswer({
      cells: [
        { type: 'markdown', title: null, source: ' Note ', chart: null },
        { type: 'sql', title: 'T', source: '  ', chart: null },
        {
          type: 'sql',
          title: null,
          source: 'select 1',
          chart: { type: 'bar', x: 'a', y: ['b', 'c', 'd', 'e'] },
        },
        { type: 'sql', title: 'U', source: 'select 2', chart: { type: 'bar', x: 'a', y: [] } },
      ],
    })
    expect(cells).toMatchObject([
      { type: 'markdown', source: 'Note' },
      { type: 'sql', view: 'chart', chart: { y: ['b', 'c', 'd'] } },
      { type: 'sql', title: 'U', view: 'table' },
    ])
  })
})
