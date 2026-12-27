// What a notebook is, and how it is written to a file.
//
// A notebook holds queries and notes, never results: running it again reads today's data.
// The file is Markdown that reads well on its own, so it can live in a repository and be
// reviewed like code. A fenced ```sql block is a query cell, everything between is a note.

import { z } from 'zod'

export const NOTEBOOK_FILE_VERSION = 1
export const MAX_CELLS = 200
export const MAX_CELL_LENGTH = 200_000
export const MAX_NOTEBOOK_BYTES = 1_000_000
export const MAX_SERIES = 3
/** Rows a cell shows at most. More are cut off, and the cell says so. */
export const MAX_ROWS = 1000

export const chartSchema = z.object({
  type: z.enum(['line', 'bar', 'area']),
  /** Column along the bottom */
  x: z.string().max(200),
  /** Columns that are drawn */
  y: z.array(z.string().max(200)).max(MAX_SERIES),
  stacked: z.boolean().optional(),
})

export const sqlCellSchema = z.object({
  id: z.string().min(1).max(64),
  type: z.literal('sql'),
  title: z.string().max(200).optional(),
  source: z.string().max(MAX_CELL_LENGTH),
  view: z.enum(['table', 'chart']).default('table'),
  chart: chartSchema.optional(),
})

export const markdownCellSchema = z.object({
  id: z.string().min(1).max(64),
  type: z.literal('markdown'),
  source: z.string().max(MAX_CELL_LENGTH),
})

export const cellSchema = z.discriminatedUnion('type', [sqlCellSchema, markdownCellSchema])

export const cellsSchema = z
  .array(cellSchema)
  .max(MAX_CELLS, `A notebook holds at most ${MAX_CELLS} cells`)
  .refine((cells) => new Set(cells.map((cell) => cell.id)).size === cells.length, {
    message: 'Two cells have the same id',
  })

export const nameSchema = z
  .string()
  .trim()
  .min(1, 'Give the notebook a name')
  .max(120, 'Keep the name under 120 characters')
export const descriptionSchema = z
  .string()
  .trim()
  .max(500, 'Keep the description under 500 characters')

export type NotebookChart = z.infer<typeof chartSchema>
export type SqlCell = z.infer<typeof sqlCellSchema>
export type MarkdownCell = z.infer<typeof markdownCellSchema>
export type NotebookCell = z.infer<typeof cellSchema>

export type NotebookSummary = {
  id: string
  name: string
  description: string
  cell_count: number
  created_at: string
  updated_at: string
}

export type Notebook = Omit<NotebookSummary, 'cell_count'> & {
  cells: NotebookCell[]
  /** Goes up with every save, so that two open tabs cannot overwrite each other unnoticed */
  version: number
}

export type NotebookFile = { name: string; description: string; cells: NotebookCell[] }

export class NotebookFileError extends Error {}

export function newCellId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `cell-${Date.now()}-${Math.random()}`
}

export function newSqlCell(source = '', extra: Partial<Omit<SqlCell, 'id' | 'type'>> = {}) {
  return { view: 'table', ...extra, id: newCellId(), type: 'sql', source } as SqlCell
}

export function newMarkdownCell(source = ''): MarkdownCell {
  return { id: newCellId(), type: 'markdown', source }
}

// ---------------------------------------------------------------------------
// The file
// ---------------------------------------------------------------------------

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/
/** Between two notes that follow each other, which would otherwise read back as one */
const SEPARATOR = '<!-- cell -->'
const SEPARATOR_LINE = /^<!-- (\\*)cell -->$/

const trimBlankLines = (text: string) => text.replace(/^(?:[ \t]*\n)+/, '').replace(/\s+$/, '')

/** Walks over the lines of a note, telling which of them open a fenced block. */
function mapFences(text: string, change: (info: string) => string): { text: string; open: string } {
  let open = ''
  const lines = text.split('\n').map((line) => {
    if (open) {
      if (isClosingFence(line, open)) open = ''
      return line
    }
    const match = FENCE.exec(line)
    if (!match || isInlineCode(match[1], match[2])) return line
    open = match[1]
    return line.slice(0, line.length - match[2].length) + change(match[2])
  })
  return { text: lines.join('\n'), open }
}

/** "```a```" on one line is code inside a sentence, not a block. */
const isInlineCode = (fence: string, info: string) => fence.startsWith('`') && info.includes('`')

function isClosingFence(line: string, open: string) {
  const match = FENCE.exec(line)
  return (
    !!match && match[1][0] === open[0] && match[1].length >= open.length && match[2].trim() === ''
  )
}

const isSqlInfo = (info: string) => /^\s*sql(\s|$)/i.test(info)
const EXAMPLE = / example$/

/** A note may show SQL of its own. Marked as an example, it does not turn into a query cell. */
function noteToFile(source: string): string {
  const { text, open } = mapFences(trimBlankLines(source), (info) =>
    isSqlInfo(info) ? `${info.trimEnd()} example` : info
  )
  const closed = open ? `${text}\n${open}` : text
  return closed
    .split('\n')
    .map((line) => (SEPARATOR_LINE.test(line) ? line.replace('<!-- ', '<!-- \\') : line))
    .join('\n')
}

function noteFromFile(text: string): string {
  return mapFences(trimBlankLines(text), (info) =>
    isSqlInfo(info) ? info.replace(EXAMPLE, '') : info
  )
    .text.split('\n')
    .map((line) => (SEPARATOR_LINE.test(line) ? line.replace('<!-- \\', '<!-- ') : line))
    .join('\n')
}

function sqlToFile(cell: SqlCell): string {
  const settings: Record<string, unknown> = {}
  if (cell.title) settings.title = cell.title
  if (cell.view === 'chart') settings.view = 'chart'
  if (cell.chart) settings.chart = cell.chart
  // The line that opens a block may not hold a backtick
  const info = Object.keys(settings).length
    ? ` ${JSON.stringify(settings).replaceAll('`', '\\u0060')}`
    : ''
  const longest = Math.max(
    2,
    ...Array.from(cell.source.matchAll(/^ {0,3}(`{3,})/gm), (match) => match[1].length)
  )
  const fence = '`'.repeat(longest + 1)
  return `${fence}sql${info}\n${cell.source.replace(/\s+$/, '')}\n${fence}`
}

export function notebookToFile(notebook: NotebookFile): string {
  const parts = [
    [
      '---',
      `socket_notebook: ${NOTEBOOK_FILE_VERSION}`,
      `name: ${JSON.stringify(notebook.name)}`,
      ...(notebook.description ? [`description: ${JSON.stringify(notebook.description)}`] : []),
      '---',
    ].join('\n'),
  ]
  notebook.cells.forEach((cell, index) => {
    if (cell.type === 'markdown' && notebook.cells[index - 1]?.type === 'markdown') {
      parts.push(SEPARATOR)
    }
    parts.push(cell.type === 'sql' ? sqlToFile(cell) : noteToFile(cell.source))
  })
  return `${parts.filter(Boolean).join('\n\n')}\n`
}

function readHeader(lines: string[]): { header: Record<string, string>; rest: string[] } {
  if (lines[0]?.trim() !== '---') return { header: {}, rest: lines }
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---')
  if (end === -1) return { header: {}, rest: lines }
  const header: Record<string, string> = {}
  for (const line of lines.slice(1, end)) {
    const match = /^([a-z_]+):\s*(.*)$/i.exec(line)
    if (!match) continue
    const value = match[2].trim()
    try {
      header[match[1]] = value.startsWith('"') ? String(JSON.parse(value)) : value
    } catch {
      header[match[1]] = value
    }
  }
  return { header, rest: lines.slice(end + 1) }
}

function readSettings(info: string): Partial<SqlCell> {
  const text = info.replace(/^\s*sql/i, '').trim()
  if (!text.startsWith('{')) return {}
  try {
    const raw = JSON.parse(text)
    const chart = chartSchema.safeParse(raw.chart)
    return {
      ...(typeof raw.title === 'string' && raw.title ? { title: raw.title.slice(0, 200) } : {}),
      ...(raw.view === 'chart' ? { view: 'chart' as const } : {}),
      ...(chart.success ? { chart: chart.data } : {}),
    }
  } catch {
    return {}
  }
}

/** Reads a notebook file. Any Markdown file works; a `.sql` file becomes one query. */
export function notebookFromFile(text: string, fileName = 'Notebook'): NotebookFile {
  if (text.length > MAX_NOTEBOOK_BYTES) throw new NotebookFileError('This file is over 1 MB')
  const fallbackName =
    fileName
      .replace(/^.*[\\/]/, '')
      .replace(/(\.notebook)?\.(md|markdown|sql|txt)$/i, '')
      .trim()
      .slice(0, 120) || 'Notebook'
  const clean = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')

  if (/\.sql$/i.test(fileName)) {
    return { name: fallbackName, description: '', cells: [newSqlCell(clean.trim())] }
  }

  const { header, rest } = readHeader(clean.split('\n'))
  if (header.socket_notebook && Number(header.socket_notebook) > NOTEBOOK_FILE_VERSION) {
    throw new NotebookFileError(
      'This file was written by a newer version of Socket. Update this server first.'
    )
  }

  const cells: NotebookCell[] = []
  let note: string[] = []
  // A separator on its own stands for an empty note next to it, which is not worth keeping
  const endNote = () => {
    const source = noteFromFile(note.join('\n'))
    if (source) cells.push(newMarkdownCell(source))
    note = []
  }

  for (let i = 0; i < rest.length; i++) {
    const line = rest[i]
    if (line === SEPARATOR) {
      endNote()
      continue
    }
    const match = FENCE.exec(line)
    if (!match || isInlineCode(match[1], match[2])) {
      note.push(line)
      continue
    }
    let end = i + 1
    while (end < rest.length && !isClosingFence(rest[end], match[1])) end++
    if (isSqlInfo(match[2]) && !EXAMPLE.test(match[2])) {
      endNote()
      cells.push(
        newSqlCell(
          rest
            .slice(i + 1, end)
            .join('\n')
            .trimEnd(),
          readSettings(match[2])
        )
      )
    } else {
      note.push(...rest.slice(i, end + 1))
    }
    i = end
  }
  endNote()

  const parsed = cellsSchema.safeParse(cells)
  if (!parsed.success) throw new NotebookFileError(parsed.error.issues[0].message)
  return {
    name: (header.name || fallbackName).trim().slice(0, 120) || 'Notebook',
    description: (header.description || '').trim().slice(0, 500),
    cells: parsed.data,
  }
}

export function notebookFileName(name: string) {
  const slug = name
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
  return `${slug || 'notebook'}.notebook.md`
}

// ---------------------------------------------------------------------------
// Charts
// ---------------------------------------------------------------------------

export type Row = Record<string, unknown>

/** Postgres sends large and exact numbers as text, so "12" counts as a number too. */
export function toNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string' || !/^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(value.trim())) return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

const present = (rows: readonly Row[], column: string) =>
  rows.map((row) => row[column]).filter((value) => value !== null && value !== undefined)

export function isNumericColumn(rows: readonly Row[], column: string) {
  const values = present(rows, column)
  return values.length > 0 && values.every((value) => toNumber(value) !== null)
}

/**
 * Reads a date the way Postgres writes it, "2026-12-01 09:30:00+00", which browsers do not
 * all understand. NaN when it is not a date.
 */
export function parseTimestamp(value: unknown): number {
  const match =
    typeof value === 'string' &&
    /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}(?::?\d{2})?)?)?$/i.exec(
      value
    )
  if (!match) return NaN
  const [, day, time = '00:00', zone = ''] = match
  return Date.parse(`${day}T${time}${/^[+-]\d{2}$/.test(zone) ? `${zone}:00` : zone}`)
}

export function isDateColumn(rows: readonly Row[], column: string) {
  const values = present(rows, column)
  return values.length > 0 && values.every((value) => !Number.isNaN(parseTimestamp(value)))
}

/** A first chart for a result: what a person would most likely pick themselves. */
export function suggestChart(rows: readonly Row[]): NotebookChart | undefined {
  const columns = Object.keys(rows[0] ?? {})
  const numeric = columns.filter((column) => isNumericColumn(rows, column))
  if (numeric.length === 0) return undefined
  const x =
    columns.find((column) => isDateColumn(rows, column)) ??
    columns.find((column) => !numeric.includes(column)) ??
    (numeric.length > 1 ? numeric[0] : undefined)
  if (!x) return undefined
  const y = numeric.filter((column) => column !== x).slice(0, MAX_SERIES)
  return { type: isDateColumn(rows, x) ? 'line' : 'bar', x, y: y.slice(0, 1) }
}
