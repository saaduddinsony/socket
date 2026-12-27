// The changes a pipeline sends, and how a batch of them is boiled down for a destination
// that keeps a copy of the table.

import type { TableRef } from '@/lib/pipelines/pipelines'

export type SourceColumn = {
  name: string
  /** As Postgres writes it, e.g. "numeric(10,2)". "text" for types a destination cannot know */
  type: string
}

export type SourceTable = TableRef & {
  oid: number
  columns: SourceColumn[]
  /** Columns of the primary key, in its order */
  key: string[]
}

/** Every value as Postgres writes it as text. A column that is missing was not sent. */
export type Row = Record<string, string | null>

export type Change = {
  op: 'copy' | 'insert' | 'update' | 'delete' | 'truncate'
  table: SourceTable
  /** Where in the change stream this is. Changes of one row always have rising positions. */
  lsn: bigint
  /** Counts the changes at one position, which a bulk insert can share */
  sequence: number
  committedAt: Date | null
  /** The whole row after the change. Not there for delete and truncate */
  row?: Row
  /** The key of the row: before the change where the key itself changed, otherwise the same */
  key?: Row
}

export const pick = (row: Row, columns: string[]): Row =>
  Object.fromEntries(columns.map((column) => [column, row[column] ?? null]))

export const keyText = (row: Row, key: string[]) =>
  JSON.stringify(key.map((column) => row[column] ?? null))

export type Mirror = {
  table: SourceTable
  /** Empty the table before anything else */
  truncate: boolean
  deletes: { key: Row; lsn: bigint }[]
  upserts: { row: Row; lsn: bigint }[]
}

/**
 * What has to happen to a copy of each table to be where the batch ends. Each row is in
 * it at most once, as its last state, so the order of the writes does not matter.
 */
export function toMirrors(changes: Change[]): Mirror[] {
  type State = { truncate: boolean; table: SourceTable; rows: Map<string, Change> }
  const tables = new Map<number, State>()
  for (const change of changes) {
    const { table } = change
    let state = tables.get(table.oid)
    if (!state) tables.set(table.oid, (state = { truncate: false, table, rows: new Map() }))
    // A batch can hold a table before and after a column was added
    state.table = table
    if (change.op === 'truncate') {
      state.truncate = true
      state.rows.clear()
      continue
    }
    if (change.op === 'delete') {
      set(state.rows, keyText(change.key!, table.key), change)
      continue
    }
    const next = keyText(change.row!, table.key)
    if (change.key) {
      const before = keyText(change.key, table.key)
      if (before !== next) set(state.rows, before, { ...change, op: 'delete', row: undefined })
    }
    set(state.rows, next, change)
  }
  return [...tables.values()].map(({ table, truncate, rows }) => {
    const mirror: Mirror = { table, truncate, deletes: [], upserts: [] }
    for (const change of rows.values()) {
      if (change.op === 'delete') {
        mirror.deletes.push({ key: pick(change.key!, table.key), lsn: change.lsn })
      } else mirror.upserts.push({ row: change.row!, lsn: change.lsn })
    }
    return mirror
  })
}

function set(rows: Map<string, Change>, key: string, change: Change) {
  // Last write wins, also in order
  rows.delete(key)
  rows.set(key, change)
}
