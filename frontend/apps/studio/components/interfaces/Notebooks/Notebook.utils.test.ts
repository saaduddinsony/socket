import { describe, expect, it } from 'vitest'

import {
  copyCell,
  describeRows,
  editorHeight,
  insertCells,
  isReadOnlyRefusal,
  moveCell,
  patchCell,
} from './Notebook.utils'
import { newMarkdownCell, newSqlCell } from '@/lib/notebooks/notebook'

const a = newSqlCell('a')
const b = newMarkdownCell('b')
const c = newSqlCell('c')

describe('changing the list of cells', () => {
  it('puts cells at the top, between and at the end', () => {
    expect(insertCells([a, b], -1, [c])).toEqual([c, a, b])
    expect(insertCells([a, b], 0, [c])).toEqual([a, c, b])
    expect(insertCells([a, b], 1, [c])).toEqual([a, b, c])
  })

  it('moves a cell one place, and not past the ends', () => {
    expect(moveCell([a, b, c], b.id, -1)).toEqual([b, a, c])
    expect(moveCell([a, b, c], b.id, 1)).toEqual([a, c, b])
    const cells = [a, b, c]
    expect(moveCell(cells, a.id, -1)).toBe(cells)
    expect(moveCell(cells, c.id, 1)).toBe(cells)
    expect(moveCell(cells, 'gone', 1)).toBe(cells)
  })

  it('changes one cell and leaves the others alone', () => {
    const next = patchCell([a, b], a.id, { view: 'chart' })
    expect(next[0]).toEqual({ ...a, view: 'chart' })
    expect(next[1]).toBe(b)
  })

  it('gives a copy an id of its own', () => {
    expect(copyCell(a)).toMatchObject({ source: 'a' })
    expect(copyCell(a).id).not.toBe(a.id)
  })
})

describe('what a cell says', () => {
  it('counts rows', () => {
    const rows = [{ n: 1 }]
    expect(describeRows({ rows, truncated: false, duration_ms: 12 })).toBe('1 row · 12 ms')
    expect(describeRows({ rows: [], truncated: false, duration_ms: 2500 })).toBe('0 rows · 2.5 s')
    expect(describeRows({ rows, truncated: true, duration_ms: 1 })).toMatch(/^First 1 rows/)
  })

  it('explains a refusal only while the notebook just reads', () => {
    const message = 'cannot execute DELETE in a read-only transaction'
    expect(isReadOnlyRefusal(message, false)).toBe(true)
    expect(isReadOnlyRefusal('permission denied for table users', false)).toBe(true)
    expect(isReadOnlyRefusal(message, true)).toBe(false)
    expect(isReadOnlyRefusal('syntax error at or near "selec"', false)).toBe(false)
  })

  it('keeps a query between 3 and 30 lines tall', () => {
    expect(editorHeight('')).toBe(editorHeight('a\nb'))
    expect(editorHeight('\n'.repeat(500))).toBe(editorHeight('\n'.repeat(40)))
    expect(editorHeight('\n'.repeat(10))).toBeGreaterThan(editorHeight(''))
  })
})
