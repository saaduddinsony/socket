import { beforeEach, describe, expect, it, vi } from 'vitest'

import { deleteSavedContent, getSavedContent, isSavedContentType, saveContent } from './saved-content'

const sql = vi.hoisted(() => vi.fn())
vi.mock('./query', () => ({ executeQuery: sql }))
vi.mock('./metadata', () => ({ ensureMetadataSchema: vi.fn() }))

const id = '7f0c2f0e-6c1c-4a53-9a2b-1c36b7a4b3aa'
const chart = { id: 'c1', x: 0, y: 0, w: 1, h: 1, label: 'Requests', attribute: 'total_requests' }
const report = {
  id,
  type: 'report',
  name: ' Weekly ',
  content: { schema_version: 1, period_start: {}, period_end: {}, interval: '1d', layout: [chart] },
}
const last = () => sql.mock.calls.at(-1)![0] as { query: string; parameters: unknown[] }

beforeEach(() => {
  sql.mockReset().mockImplementation(async ({ query }) => ({
    data: /INSERT INTO _socket_metadata.saved_content/.test(query) ? [{ id, type: 'report' }] : [],
  }))
})

describe('reports and saved log searches', () => {
  it('are saved under their project only', async () => {
    expect(await saveContent('shop', report)).toMatchObject({ id, visibility: 'project' })
    expect(last().parameters.slice(0, 4)).toEqual(['shop', id, 'report', 'Weekly'])
    await getSavedContent('other', id)
    expect(last()).toMatchObject({ parameters: ['other', id] })
    expect(last().query).toContain('project_ref = $1')
    await deleteSavedContent('shop', [id, 'not-an-id'])
    expect(last().parameters).toEqual(['shop', id])
  })

  it('leave saved SQL to the files it is in', () => {
    expect(isSavedContentType('report')).toBe(true)
    expect(isSavedContentType('log_sql')).toBe(true)
    expect(isSavedContentType('sql')).toBe(false)
  })

  it.each([
    [{ id: 'x' }, /ID is not valid/],
    [{ name: '  ' }, /name/],
    [{ content: { layout: 'none' } }, /cannot|not something/],
    [{ content: { ...report.content, note: 'x', layout: Array(201).fill(chart) } }, /not something/],
  ])('refuse %o', async (change, message) => {
    await expect(saveContent('shop', { ...report, ...change })).rejects.toThrow(message)
    expect(sql).not.toHaveBeenCalled()
  })

  it('do not take the ID of something of another kind', async () => {
    sql.mockResolvedValue({ data: [] })
    await expect(saveContent('shop', report)).rejects.toThrow(/Something else/)
  })
})
