import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Plus, X } from 'lucide-react'
import { useId, useState } from 'react'
import { toast } from 'sonner'
import {
  Button,
  CardContent,
  Command_Shadcn_,
  CommandEmpty_Shadcn_,
  CommandGroup_Shadcn_,
  CommandInput_Shadcn_,
  CommandItem_Shadcn_,
  CommandList_Shadcn_,
  Popover_Shadcn_,
  PopoverContent_Shadcn_,
  PopoverTrigger_Shadcn_,
  Switch,
} from 'ui'
import { Admonition } from 'ui-patterns/admonition'

import { useSessionAccessTokenQuery } from '@/data/auth/session-access-token-query'
import {
  hasAiAuth,
  projectCopilotApi,
  type ProjectCopilotColumn,
  type ProjectCopilotColumns,
} from '@/lib/ai-api'

const columnsKey = (projectRef: string) => ['projects', projectRef, 'copilot-columns'] as const

/** Schemas of the services beside the database. What they keep out is shown on request only. */
const SERVICES = ['ai', 'auth', 'realtime', 'storage']
const MAX_SHOWN = 100

const nameOf = ({ schema, table, column }: ProjectCopilotColumn) => `${schema}.${table}.${column}`

type Table = ProjectCopilotColumns['tables'][number]
const keptIn = (tables: Table[]) =>
  tables
    .map((table) => ({ ...table, columns: table.columns.filter(({ kept }) => kept) }))
    .filter(({ columns }) => columns.length > 0)

interface RowReadingProps {
  projectRef: string
  checked: boolean
  isSaving: boolean
  onChange: (checked: boolean) => void
}

/**
 * The switch that lets Copilot read rows, with what then stays out and what does not. It can be
 * switched on only when that list is there to be read.
 */
export function RowReading({ projectRef, checked, isSaving, onChange }: RowReadingProps) {
  const id = useId()
  const queryClient = useQueryClient()
  const { data: token } = useSessionAccessTokenQuery()
  const { data, error, refetch, isFetching } = useQuery({
    queryKey: columnsKey(projectRef),
    queryFn: () => projectCopilotApi.getColumns(token || '', projectRef),
    enabled: hasAiAuth(token),
    staleTime: 0,
    retry: false,
  })
  const { mutate: setColumn, isPending: isChanging } = useMutation({
    mutationFn: ({ column, keep }: { column: ProjectCopilotColumn; keep: boolean }) =>
      projectCopilotApi.setColumn(token || '', projectRef, column, keep),
    onSuccess: (list) => queryClient.setQueryData(columnsKey(projectRef), list),
    onError: (failure) => toast.error(failure.message),
  })

  return (
    <CardContent className="space-y-4">
      <div className="flex items-start justify-between gap-6">
        <div className="space-y-0.5">
          <label htmlFor={`${id}-rows`} className="text-sm text-foreground">
            Copilot may read rows
          </label>
          <p id={`${id}-about`} className="text-sm text-foreground-light">
            Rows of your tables then go to the provider of the model when a question needs them, up
            to 50 at a time. When this is off, Copilot sees only how your tables are built.
          </p>
        </div>
        <Switch
          id={`${id}-rows`}
          aria-describedby={`${id}-about ${id}-limit`}
          checked={checked}
          disabled={isSaving || (!checked && !data)}
          onCheckedChange={onChange}
        />
      </div>

      <Admonition
        type="warning"
        title="Copilot knows a secret only by the name of its column"
        description={
          <span id={`${id}-limit`}>
            A password or key in a column with a plain name, such as <code>notes</code>, still goes
            to the provider once Copilot may read rows. Check the list below{' '}
            {checked ? 'and add' : 'before you switch this on, and add'} every column that has to
            stay out.
          </span>
        }
      />

      <section aria-labelledby={`${id}-kept`} className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id={`${id}-kept`} className="text-sm text-foreground">
            Columns kept from Copilot in this project
          </h3>
          {data && (
            <AddColumn
              tables={data.tables}
              disabled={isChanging}
              onAdd={(column) => setColumn({ column, keep: true })}
            />
          )}
        </div>
        {error && (
          <Admonition
            type="warning"
            title="The list of columns did not load"
            description={
              <span className="flex flex-col items-start gap-2">
                {error.message}
                <Button type="default" size="tiny" loading={isFetching} onClick={() => refetch()}>
                  Try again
                </Button>
              </span>
            }
          />
        )}
        {!data && !error && <p className="text-sm text-foreground-lighter">Loading the list…</p>}
        {data && (
          <KeptColumns
            list={data}
            disabled={isChanging}
            onRemove={(column) => setColumn({ column, keep: false })}
          />
        )}
      </section>
    </CardContent>
  )
}

interface KeptColumnsProps {
  list: ProjectCopilotColumns
  disabled: boolean
  onRemove: (column: ProjectCopilotColumn) => void
}

function KeptColumns({ list, disabled, onRemove }: KeptColumnsProps) {
  const [showServices, setShowServices] = useState(false)
  const kept = keptIn(list.tables)
  const own = kept.filter(({ schema }) => !SERVICES.includes(schema))
  const services = kept.filter(({ schema }) => SERVICES.includes(schema))
  const count = services.reduce((all, { columns }) => all + columns.length, 0)

  return (
    <div className="space-y-3 text-sm">
      {list.missing.length > 0 && (
        <Admonition
          type="warning"
          title="Copilot reads no rows now"
          description={
            <div className="space-y-2">
              <p>
                These columns are on your list and are not in the database any more. If one has
                another name now, add it under that name first. Then remove the old one.
              </p>
              <ul className="flex flex-wrap gap-2">
                {list.missing.map((column) => (
                  <Column
                    key={nameOf(column)}
                    name={nameOf(column)}
                    disabled={disabled}
                    onRemove={() => onRemove(column)}
                  />
                ))}
              </ul>
            </div>
          }
        />
      )}
      {own.length > 0 ? (
        <Tables tables={own} disabled={disabled} onRemove={onRemove} />
      ) : (
        <p className="text-foreground-light">
          None of your tables has a column with the name of a secret, and you added none.
        </p>
      )}
      {services.length > 0 && (
        <>
          <Button
            type="text"
            size="tiny"
            className="-ml-2.5"
            aria-expanded={showServices}
            onClick={() => setShowServices(!showServices)}
          >
            {showServices ? 'Hide' : 'Show'} {count} more in the tables of Auth, Storage and AI
          </Button>
          {showServices && <Tables tables={services} disabled={disabled} onRemove={onRemove} />}
        </>
      )}
      <p className="text-foreground-lighter">
        Copilot also reads no view that uses one of these columns, no Vault, no sessions and no keys
        of AI providers. Partitions, and columns that Postgres computes from a column that is kept,
        are kept with it.
      </p>
    </div>
  )
}

function Tables({
  tables,
  disabled,
  onRemove,
}: { tables: Table[] } & Omit<KeptColumnsProps, 'list'>) {
  return (
    <dl className="divide-y rounded-md border">
      {tables.map(({ schema, name: table, columns }) => (
        <div
          key={`${schema}.${table}`}
          className="flex flex-col gap-2 px-3 py-2 sm:flex-row sm:items-start"
        >
          <dt className="shrink-0 break-all font-mono text-xs leading-6 text-foreground-light sm:w-56">
            {schema}.{table}
          </dt>
          <dd className="min-w-0 flex-1">
            <ul className="flex flex-wrap gap-2">
              {columns.map(({ name, kept }) => (
                <Column
                  key={name}
                  name={name}
                  disabled={disabled}
                  onRemove={
                    kept === 'list' ? () => onRemove({ schema, table, column: name }) : undefined
                  }
                />
              ))}
            </ul>
          </dd>
        </div>
      ))}
    </dl>
  )
}

function Column({
  name,
  disabled,
  onRemove,
}: {
  name: string
  disabled: boolean
  onRemove?: () => void
}) {
  return (
    <li className="flex max-w-full items-center gap-1 rounded border bg-surface-200 px-2 font-mono text-xs leading-6 text-foreground">
      <span className="break-all">{name}</span>
      {onRemove && (
        <button
          type="button"
          disabled={disabled}
          aria-label={`Let Copilot read ${name}`}
          className="-mr-1 rounded p-1 text-foreground-lighter hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted disabled:opacity-50"
          onClick={onRemove}
        >
          <X size={12} aria-hidden />
        </button>
      )}
    </li>
  )
}

interface AddColumnProps {
  tables: Table[]
  disabled: boolean
  onAdd: (column: ProjectCopilotColumn) => void
}

function AddColumn({ tables, disabled, onAdd }: AddColumnProps) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const words = search.toLowerCase().split(/\s+/).filter(Boolean)
  // The tables of the project come first
  const found = [...tables]
    .sort((a, b) => Number(SERVICES.includes(a.schema)) - Number(SERVICES.includes(b.schema)))
    .flatMap(({ schema, name: table, columns }) =>
      columns.filter(({ kept }) => !kept).map(({ name }) => ({ schema, table, column: name }))
    )
    .filter((column) => words.every((word) => nameOf(column).toLowerCase().includes(word)))

  return (
    <Popover_Shadcn_ open={open} onOpenChange={setOpen}>
      <PopoverTrigger_Shadcn_ asChild>
        <Button type="default" size="tiny" icon={<Plus size={14} />} disabled={disabled}>
          Add a column
        </Button>
      </PopoverTrigger_Shadcn_>
      <PopoverContent_Shadcn_ align="end" className="w-80 max-w-[calc(100vw-2rem)] p-0">
        <Command_Shadcn_ shouldFilter={false}>
          <CommandInput_Shadcn_
            placeholder="Search a table or column"
            value={search}
            onValueChange={setSearch}
          />
          <CommandList_Shadcn_>
            <CommandEmpty_Shadcn_>No column with this name</CommandEmpty_Shadcn_>
            <CommandGroup_Shadcn_>
              {found.slice(0, MAX_SHOWN).map((column) => (
                <CommandItem_Shadcn_
                  key={JSON.stringify(column)}
                  value={JSON.stringify(column)}
                  className="break-all font-mono text-xs"
                  onSelect={() => {
                    onAdd(column)
                    setOpen(false)
                    setSearch('')
                  }}
                >
                  {nameOf(column)}
                </CommandItem_Shadcn_>
              ))}
            </CommandGroup_Shadcn_>
          </CommandList_Shadcn_>
          {found.length > MAX_SHOWN && (
            <p className="border-t px-3 py-2 text-xs text-foreground-lighter">
              {found.length - MAX_SHOWN} more. Type a name to find them.
            </p>
          )}
        </Command_Shadcn_>
      </PopoverContent_Shadcn_>
    </Popover_Shadcn_>
  )
}
