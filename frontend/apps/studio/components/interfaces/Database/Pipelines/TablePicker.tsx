import { useMemo, useState } from 'react'
import { Checkbox_Shadcn_, Input_Shadcn_ } from 'ui'
import { Admonition } from 'ui-patterns/admonition'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import { toggleTables } from './Pipelines.utils'
import { useSourceTablesQuery } from '@/data/pipelines/pipelines-query'
import { tableKey, type SourceTableInfo, type TableRef } from '@/lib/pipelines/pipelines'

export const TablePicker = ({
  projectRef,
  value,
  onChange,
}: {
  projectRef: string
  value: TableRef[]
  onChange: (tables: TableRef[]) => void
}) => {
  const [search, setSearch] = useState('')
  const { data, error, isPending } = useSourceTablesQuery(projectRef, true)
  const chosen = useMemo(() => new Set(value.map(tableKey)), [value])

  // A chosen table that is gone from the database stays in the list, so that it can be taken out
  const tables = useMemo(() => {
    const known = new Set((data ?? []).map(tableKey))
    const gone: SourceTableInfo[] = value
      .filter((table) => !known.has(tableKey(table)))
      .map((table) => ({ ...table, rows_estimate: 0, problem: 'This table is gone' }))
    return data ? [...data, ...gone] : []
  }, [data, value])

  if (isPending) return <GenericSkeletonLoader />
  if (error) {
    return (
      <Admonition
        type="warning"
        title="The tables could not be read"
        description={error.message}
        className="mb-0"
      />
    )
  }
  if (tables.length === 0) {
    return (
      <p className="text-sm text-foreground-light">
        This project has no tables yet. Make one first, then come back.
      </p>
    )
  }

  const words = search.trim().toLowerCase()
  const shown = tables.filter(({ schema, name }) =>
    `${schema}.${name}`.toLowerCase().includes(words)
  )
  const usable = shown.filter(({ problem }) => !problem)
  const allChosen = usable.length > 0 && usable.every((table) => chosen.has(tableKey(table)))

  return (
    <div className="overflow-hidden rounded-md border">
      <div className="flex items-center gap-3 border-b bg-surface-100 px-3 py-2">
        <Checkbox_Shadcn_
          aria-label="All tables in this list"
          checked={allChosen}
          disabled={usable.length === 0}
          onCheckedChange={(on) => onChange(toggleTables(value, usable, on === true))}
        />
        <Input_Shadcn_
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Search tables"
          aria-label="Search tables"
          className="h-7 text-xs"
        />
        <span className="shrink-0 text-xs text-foreground-lighter">{value.length} picked</span>
      </div>
      <ul className="max-h-72 divide-y overflow-y-auto">
        {shown.map((table) => {
          const key = tableKey(table)
          const isChosen = chosen.has(key)
          return (
            <li key={key}>
              <label className="flex cursor-pointer items-start gap-3 px-3 py-2 text-sm hover:bg-surface-200">
                <Checkbox_Shadcn_
                  className="mt-0.5"
                  checked={isChosen}
                  disabled={!!table.problem && !isChosen}
                  onCheckedChange={(on) => onChange(toggleTables(value, [table], on === true))}
                />
                <span className="min-w-0 flex-1">
                  <span
                    className={
                      table.problem
                        ? 'break-all text-foreground-lighter'
                        : 'break-all text-foreground'
                    }
                  >
                    {table.schema !== 'public' && (
                      <span className="text-foreground-lighter">{table.schema}.</span>
                    )}
                    {table.name}
                  </span>
                  {table.problem && (
                    <span className="block text-xs text-foreground-lighter">{table.problem}</span>
                  )}
                </span>
                {table.rows_estimate > 0 && (
                  <span className="shrink-0 text-xs text-foreground-lighter">
                    about {table.rows_estimate.toLocaleString()} rows
                  </span>
                )}
              </label>
            </li>
          )
        })}
        {shown.length === 0 && (
          <li className="px-3 py-3 text-sm text-foreground-lighter">
            No table matches “{search.trim()}”
          </li>
        )}
      </ul>
    </div>
  )
}
