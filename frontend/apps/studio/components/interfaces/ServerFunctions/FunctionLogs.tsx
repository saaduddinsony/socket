import { Pause, Play, Search } from 'lucide-react'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import {
  Badge,
  Button,
  Card,
  cn,
  Input_Shadcn_,
  Select_Shadcn_,
  SelectContent_Shadcn_,
  SelectItem_Shadcn_,
  SelectTrigger_Shadcn_,
  SelectValue_Shadcn_,
} from 'ui'
import { Admonition } from 'ui-patterns/admonition'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import { formatDuration, statusVariant } from './ServerFunctions.utils'
import {
  getOlderLogs,
  useFunctionLogsQuery,
  type StoredLogLine,
} from '@/data/functions/functions-query'

const KINDS = [
  { value: 'all', label: 'Everything' },
  { value: 'request', label: 'Requests' },
  { value: 'log', label: 'Printed lines' },
  { value: 'error', label: 'Errors' },
]

const LEVEL_COLOUR: Record<string, string> = {
  error: 'text-destructive',
  warning: 'text-warning',
  debug: 'text-foreground-lighter',
  info: 'text-foreground-light',
}

const time = (value: string) =>
  new Date(value).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })

const LogRow = ({ line }: { line: StoredLogLine }) => (
  <li className="flex flex-col gap-1 border-b border-default px-4 py-2 last:border-b-0 sm:flex-row sm:gap-3">
    <span className="shrink-0 text-xs text-foreground-lighter tabular-nums sm:w-36 sm:pt-0.5">
      {time(line.at)}
    </span>
    <div className="min-w-0 flex-1">
      {line.kind === 'request' ? (
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={statusVariant(line.status)}>{line.status}</Badge>
          <code className="text-xs text-foreground break-all">{line.message}</code>
          <span className="text-xs text-foreground-lighter">
            {formatDuration(line.duration_ms)}
          </span>
        </div>
      ) : (
        <pre
          className={cn(
            'whitespace-pre-wrap break-words font-mono text-xs',
            LEVEL_COLOUR[line.level] ?? 'text-foreground-light',
            (line.kind === 'boot' || line.kind === 'shutdown') && 'italic text-foreground-lighter'
          )}
        >
          {line.message}
        </pre>
      )}
    </div>
  </li>
)

/** What a function printed and answered, newest first, kept for a week */
export const FunctionLogs = ({ projectRef, slug }: { projectRef?: string; slug: string }) => {
  const [kind, setKind] = useState('all')
  const [search, setSearch] = useState('')
  const [typed, setTyped] = useState('')
  const [live, setLive] = useState(true)
  const [older, setOlder] = useState<StoredLogLine[]>([])
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [reachedEnd, setReachedEnd] = useState(false)

  const filter = { kind: kind === 'all' ? undefined : kind, search: search || undefined }
  const {
    data: newest,
    error,
    isPending,
  } = useFunctionLogsQuery(projectRef, slug, filter, { live })

  // Typing searches after a short pause
  useEffect(() => {
    const timer = setTimeout(() => setSearch(typed.trim()), 300)
    return () => clearTimeout(timer)
  }, [typed])

  // Older pages belong to one filter
  useEffect(() => {
    setOlder([])
    setReachedEnd(false)
  }, [kind, search, slug])

  const lines = [
    ...(newest ?? []),
    ...older.filter((line) => !newest?.some((n) => n.id === line.id)),
  ]
  const last = lines[lines.length - 1]
  // Lines of one function arrive in batches from two places, so show them by their own time
  const shown = [...lines].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))

  const loadOlder = async () => {
    if (!projectRef || !last) return
    setLoadingOlder(true)
    try {
      const page = await getOlderLogs(projectRef, slug, last.id, filter)
      if (page.length === 0) setReachedEnd(true)
      setOlder((current) => [...current, ...page])
    } catch (cause) {
      toast.error((cause as Error).message)
    } finally {
      setLoadingOlder(false)
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Select_Shadcn_ value={kind} onValueChange={setKind}>
          <SelectTrigger_Shadcn_ className="w-40" aria-label="Show">
            <SelectValue_Shadcn_ />
          </SelectTrigger_Shadcn_>
          <SelectContent_Shadcn_>
            {KINDS.map((item) => (
              <SelectItem_Shadcn_ key={item.value} value={item.value}>
                {item.label}
              </SelectItem_Shadcn_>
            ))}
          </SelectContent_Shadcn_>
        </Select_Shadcn_>
        <div className="relative min-w-[180px] flex-1 sm:max-w-xs">
          <Search
            size={14}
            className="absolute left-3 top-1/2 -translate-y-1/2 text-foreground-lighter"
          />
          <Input_Shadcn_
            className="pl-8"
            placeholder="Search the text"
            aria-label="Search the log"
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
          />
        </div>
        <Button
          type="default"
          className="ml-auto"
          icon={live ? <Pause size={14} /> : <Play size={14} />}
          onClick={() => setLive((current) => !current)}
        >
          {live ? 'Pause' : 'Follow'}
        </Button>
      </div>

      {error ? (
        <Admonition type="warning" title="The log could not be read" description={error.message} />
      ) : isPending ? (
        <GenericSkeletonLoader />
      ) : lines.length === 0 ? (
        <Card className="px-6 py-12 text-center">
          <p className="text-sm text-foreground">
            {search || kind !== 'all' ? 'Nothing matches' : 'Nothing logged yet'}
          </p>
          <p className="text-sm text-foreground-light mt-1">
            Requests and what the function prints with console.log appear here within a few seconds.
            Lines are kept for 7 days.
          </p>
        </Card>
      ) : (
        <Card>
          <ul>
            {shown.map((line) => (
              <LogRow key={line.id} line={line} />
            ))}
          </ul>
        </Card>
      )}

      {lines.length >= 200 && !reachedEnd && (
        <div className="flex justify-center">
          <Button type="default" onClick={loadOlder} loading={loadingOlder}>
            Load older lines
          </Button>
        </div>
      )}
    </div>
  )
}
