import type { CellResult } from '@/data/notebooks/notebooks-query'
import {
  newCellId,
  type MarkdownCell,
  type NotebookCell,
  type SqlCell,
} from '@/lib/notebooks/notebook'

export type CellRun =
  | { state: 'waiting' }
  | { state: 'running' }
  | { state: 'done'; result: CellResult; source: string }
  | { state: 'error'; message: string }

export type CellPatch = Partial<Omit<SqlCell, 'id' | 'type'>> &
  Partial<Pick<MarkdownCell, 'source'>>

/** Puts cells after the one at `index`. -1 puts them at the top. */
export const insertCells = (cells: NotebookCell[], index: number, added: NotebookCell[]) => [
  ...cells.slice(0, index + 1),
  ...added,
  ...cells.slice(index + 1),
]

export const patchCell = (cells: NotebookCell[], id: string, patch: CellPatch): NotebookCell[] =>
  cells.map((cell) => (cell.id === id ? ({ ...cell, ...patch } as NotebookCell) : cell))

export function moveCell(cells: NotebookCell[], id: string, by: 1 | -1): NotebookCell[] {
  const from = cells.findIndex((cell) => cell.id === id)
  const to = from + by
  if (from === -1 || to < 0 || to >= cells.length) return cells
  const next = [...cells]
  ;[next[from], next[to]] = [next[to], next[from]]
  return next
}

export const copyCell = (cell: NotebookCell): NotebookCell => ({ ...cell, id: newCellId() })

/** What Postgres says when a query wants to change something as the read-only user */
const READ_ONLY_REFUSAL =
  /read-only transaction|permission denied|must be (owner|superuser)|must have .* privilege/i

export const isReadOnlyRefusal = (message: string, allowChanges: boolean) =>
  !allowChanges && READ_ONLY_REFUSAL.test(message)

export const describeRows = ({ rows, truncated, duration_ms }: CellResult) => {
  const count = rows.length.toLocaleString()
  const time = duration_ms < 1000 ? `${duration_ms} ms` : `${(duration_ms / 1000).toFixed(1)} s`
  if (truncated) return `First ${count} rows, more were left out · ${time}`
  return `${count} ${rows.length === 1 ? 'row' : 'rows'} · ${time}`
}

const LINE_HEIGHT = 20
/** The height of a query: as tall as its lines, between 3 and 30 of them. */
export const editorHeight = (source: string) =>
  Math.min(30, Math.max(3, source.split('\n').length)) * LINE_HEIGHT + 24
export const EDITOR_LINE_HEIGHT = LINE_HEIGHT
