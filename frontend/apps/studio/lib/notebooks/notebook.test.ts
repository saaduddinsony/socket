import { describe, expect, it } from 'vitest'

import {
  cellsSchema,
  isDateColumn,
  isNumericColumn,
  MAX_CELLS,
  newMarkdownCell,
  newSqlCell,
  NotebookCell,
  notebookFileName,
  notebookFromFile,
  notebookToFile,
  parseTimestamp,
  suggestChart,
  toNumber,
} from './notebook'

const withoutIds = (cells: NotebookCell[]) => cells.map(({ id, ...cell }) => cell)
const roundTrip = (cells: NotebookCell[]) =>
  withoutIds(notebookFromFile(notebookToFile({ name: 'N', description: '', cells })).cells)

describe('the notebook file', () => {
  it('reads back what it wrote', () => {
    const cells = [
      newMarkdownCell('# Sign-ups\n\nWhy we look at this.'),
      newSqlCell('select 1;\n\nselect 2', {
        title: 'Per "day" with `ticks`',
        view: 'chart',
        chart: { type: 'line', x: 'day', y: ['count'], stacked: true },
      }),
      newSqlCell(''),
      newMarkdownCell('One'),
      newMarkdownCell('Two'),
    ]
    const file = notebookToFile({ name: 'A: "b"', description: 'x\ny', cells })
    const read = notebookFromFile(file)
    expect(read.name).toBe('A: "b"')
    expect(read.description).toBe('x\ny')
    expect(withoutIds(read.cells)).toEqual(withoutIds(cells))
  })

  it('writes plain Markdown a person can read', () => {
    const file = notebookToFile({
      name: 'Weekly',
      description: '',
      cells: [newMarkdownCell('Hello'), newSqlCell('select 1')],
    })
    expect(file).toBe(
      '---\nsocket_notebook: 1\nname: "Weekly"\n---\n\nHello\n\n```sql\nselect 1\n```\n'
    )
  })

  it.each([
    ['SQL shown in a note', 'Look:\n\n```sql\nselect 1\n```\n\nDone'],
    ['SQL already marked as an example', '```sql example\nselect 1\n```'],
    ['a block inside a longer block', '````md\n```sql\nselect 1\n```\n````'],
    ['a tilde block', '~~~sql\nselect 1\n~~~'],
    ['the line that separates notes', 'a\n<!-- cell -->\nb\n<!-- \\cell -->\nc'],
    ['code in a sentence', '```sql``` is a word here'],
    ['a line like the header', '---\nname: no\n---'],
  ])('keeps %s inside its note', (_, source) => {
    expect(roundTrip([newMarkdownCell(source), newSqlCell('select 2')])).toEqual([
      { type: 'markdown', source },
      { type: 'sql', source: 'select 2', view: 'table' },
    ])
  })

  it('closes a block a note left open, so the next cell stays a cell', () => {
    const cells = roundTrip([newMarkdownCell('```js\nlet a'), newSqlCell('select 2')])
    expect(cells).toHaveLength(2)
    expect(cells[1]).toMatchObject({ type: 'sql', source: 'select 2' })
  })

  it('keeps a query that holds a fence of its own', () => {
    const source = "select '\n```\n' as fence"
    expect(roundTrip([newSqlCell(source)])[0]).toMatchObject({ source })
  })

  it('takes any Markdown file, with Windows line ends', () => {
    const read = notebookFromFile('# Title\r\n\r\n```SQL\r\nselect 1;\r\n```\r\n', 'my report.md')
    expect(read.name).toBe('my report')
    expect(withoutIds(read.cells)).toEqual([
      { type: 'markdown', source: '# Title' },
      { type: 'sql', source: 'select 1;', view: 'table' },
    ])
  })

  it('takes a .sql file as one query', () => {
    const read = notebookFromFile('select 1;\nselect 2;\n', 'folder/setup.sql')
    expect(read.name).toBe('setup')
    expect(withoutIds(read.cells)).toEqual([
      { type: 'sql', source: 'select 1;\nselect 2;', view: 'table' },
    ])
  })

  it('ignores chart settings it cannot read', () => {
    const read = notebookFromFile('```sql {"view":"chart","chart":{"type":"pie"}}\nselect 1\n```')
    expect(withoutIds(read.cells)).toEqual([{ type: 'sql', source: 'select 1', view: 'chart' }])
    expect(notebookFromFile('```sql {broken\nselect 1\n```').cells).toHaveLength(1)
  })

  it('refuses a file of a newer version, and one with too many cells', () => {
    expect(() => notebookFromFile('---\nsocket_notebook: 2\n---\n')).toThrow(/newer version/)
    const many = '```sql\nselect 1\n```\n'.repeat(MAX_CELLS + 1)
    expect(() => notebookFromFile(many)).toThrow(/at most/)
  })

  it('names the file after the notebook', () => {
    expect(notebookFileName('Weekly: sign-ups / EU')).toBe('weekly-sign-ups-eu.notebook.md')
    expect(notebookFileName('সাপ্তাহিক')).toMatch(/\.notebook\.md$/)
    expect(notebookFileName('///')).toBe('notebook.notebook.md')
  })
})

describe('cells', () => {
  it('refuses two cells with the same id', () => {
    const cell = newSqlCell('select 1')
    expect(cellsSchema.safeParse([cell, cell]).success).toBe(false)
  })
})

describe('charts', () => {
  it('reads numbers that Postgres sends as text', () => {
    expect(toNumber('12.5')).toBe(12.5)
    expect(toNumber('-3')).toBe(-3)
    expect(toNumber('')).toBeNull()
    expect(toNumber('12 apples')).toBeNull()
    expect(toNumber(null)).toBeNull()
    expect(toNumber(Infinity)).toBeNull()
  })

  it('knows a date column from a number column', () => {
    const rows = [
      { day: '2026-12-01', n: '4', mixed: 1 },
      { day: null, n: null, mixed: 'x' },
    ]
    expect(isDateColumn(rows, 'day')).toBe(true)
    expect(isDateColumn(rows, 'n')).toBe(false)
    expect(isNumericColumn(rows, 'n')).toBe(true)
    expect(isNumericColumn(rows, 'mixed')).toBe(false)
  })

  it('reads times the way Postgres writes them', () => {
    const at = Date.UTC(2026, 11, 1, 9, 30)
    expect(parseTimestamp('2026-12-01 09:30:00+00')).toBe(at)
    expect(parseTimestamp('2026-12-01 15:30:00.000001+06')).toBe(at)
    expect(parseTimestamp('2026-12-01 15:00:00+05:30')).toBe(at)
    expect(parseTimestamp('2026-12-01T09:30:00.000Z')).toBe(at)
    expect(parseTimestamp('2026-12-01, a Tuesday')).toBeNaN()
    expect(parseTimestamp(20261201)).toBeNaN()
  })

  it('suggests a line over time and bars per name', () => {
    expect(suggestChart([{ n: 2, day: '2026-12-01T00:00:00Z' }])).toEqual({
      type: 'line',
      x: 'day',
      y: ['n'],
    })
    expect(suggestChart([{ plan: 'free', n: 2 }])).toEqual({ type: 'bar', x: 'plan', y: ['n'] })
  })

  it('suggests nothing when there is nothing to draw', () => {
    expect(suggestChart([])).toBeUndefined()
    expect(suggestChart([{ name: 'a' }])).toBeUndefined()
    expect(suggestChart([{ count: 4 }])).toBeUndefined()
  })
})
