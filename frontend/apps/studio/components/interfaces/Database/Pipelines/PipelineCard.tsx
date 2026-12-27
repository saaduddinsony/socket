import dayjs from 'dayjs'
import relativeTime from 'dayjs/plugin/relativeTime'
import { ChevronDown, MoreVertical, Pause, Pencil, Play, RotateCcw, Trash } from 'lucide-react'
import { useId, useState } from 'react'
import {
  Badge,
  Button,
  Card,
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from 'ui'

import { placeOf, STATES } from './Pipelines.utils'
import {
  destinationTableName,
  formatBytes,
  KIND_NAMES,
  tableKey,
  type Pipeline,
} from '@/lib/pipelines/pipelines'

dayjs.extend(relativeTime)

type Props = {
  pipeline: Pipeline
  isBusy: boolean
  onEdit: () => void
  onPause: () => void
  onResume: () => void
  onStartOver: () => void
  onDelete: () => void
}

export const PipelineCard = ({ pipeline, isBusy, ...actions }: Props) => {
  const [isOpen, setIsOpen] = useState(false)
  const detailsId = useId()
  const { state, tables } = pipeline
  const isEnded = state === 'ended'
  const isPaused = state === 'paused'
  const isWaiting = pipeline.waiting_bytes !== null && (isPaused || state === 'retrying')
  const share = isWaiting
    ? Math.min(1, pipeline.waiting_bytes! / (pipeline.max_wal_mb * 1024 * 1024))
    : 0

  return (
    <Card>
      <div className="flex items-start gap-4 px-5 py-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h2 className="break-words text-sm text-foreground">{pipeline.name}</h2>
            <Badge variant={STATES[state].badge}>{STATES[state].label}</Badge>
          </div>
          <p className="mt-1 break-all text-sm text-foreground-light">
            {KIND_NAMES[pipeline.kind]}, {placeOf(pipeline)}
          </p>
          <p className="mt-2 text-xs text-foreground-lighter">
            {pipeline.changes_sent.toLocaleString()}{' '}
            {pipeline.changes_sent === 1 ? 'change' : 'changes'} sent
            {pipeline.last_change_at && (
              <>
                , the last one made{' '}
                <time dateTime={pipeline.last_change_at}>
                  {dayjs(pipeline.last_change_at).fromNow()}
                </time>
              </>
            )}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {isEnded && (
            <Button type="primary" loading={isBusy} onClick={actions.onStartOver}>
              Start over
            </Button>
          )}
          {isPaused && (
            <Button type="default" icon={<Play />} loading={isBusy} onClick={actions.onResume}>
              Resume
            </Button>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="text"
                className="px-1.5"
                icon={<MoreVertical />}
                aria-label={`More for ${pipeline.name}`}
              />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-44">
              {!isEnded && !isPaused && (
                <DropdownMenuItem className="gap-x-2" disabled={isBusy} onClick={actions.onPause}>
                  <Pause size={14} /> Pause
                </DropdownMenuItem>
              )}
              <DropdownMenuItem className="gap-x-2" disabled={isBusy} onClick={actions.onEdit}>
                <Pencil size={14} /> Change
              </DropdownMenuItem>
              {!isEnded && (
                <DropdownMenuItem
                  className="gap-x-2"
                  disabled={isBusy}
                  onClick={actions.onStartOver}
                >
                  <RotateCcw size={14} /> Start over
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem className="gap-x-2" disabled={isBusy} onClick={actions.onDelete}>
                <Trash size={14} /> Delete
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {pipeline.message && (
        <p
          className={cn(
            'break-words border-t px-5 py-3 text-sm',
            isEnded ? 'text-destructive-600' : 'text-warning'
          )}
        >
          {pipeline.message}
        </p>
      )}

      {isWaiting && (
        <div className="border-t px-5 py-3">
          <p className="text-xs text-foreground-light">
            {formatBytes(pipeline.waiting_bytes!)} of changes are waiting on the disk of your
            database, of at most {formatBytes(pipeline.max_wal_mb * 1024 * 1024)}
          </p>
          <div className="mt-2 h-1 overflow-hidden rounded-full bg-surface-300" aria-hidden>
            <div
              className={cn('h-full', share > 0.8 ? 'bg-warning' : 'bg-foreground-lighter')}
              style={{ width: `${Math.max(1, share * 100)}%` }}
            />
          </div>
        </div>
      )}

      <div className="border-t">
        <button
          type="button"
          aria-expanded={isOpen}
          aria-controls={detailsId}
          className="flex w-full items-center justify-between px-5 py-2.5 text-left text-xs text-foreground-light transition-colors hover:text-foreground"
          onClick={() => setIsOpen(!isOpen)}
        >
          {tables.length} {tables.length === 1 ? 'table' : 'tables'}
          <ChevronDown size={14} className={cn('transition-transform', isOpen && 'rotate-180')} />
        </button>
        {isOpen && (
          <ul id={detailsId} className="divide-y border-t">
            {tables.map((table) => (
              <li
                key={tableKey(table)}
                className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 px-5 py-2.5 text-sm"
              >
                <span className="min-w-0 break-all text-foreground">
                  {table.schema}.{table.name}
                  {pipeline.kind !== 'http' && destinationTableName(table) !== table.name && (
                    <span className="text-foreground-lighter">
                      {' '}
                      as {destinationTableName(table)}
                    </span>
                  )}
                </span>
                <span className="text-xs text-foreground-lighter">{copyText(pipeline, table)}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  )
}

export function copyText(
  { copy_existing }: Pick<Pipeline, 'copy_existing'>,
  { copied, copied_rows }: Pipeline['tables'][number]
) {
  if (!copy_existing) return 'Only changes since the start'
  const rows = `${(copied_rows ?? 0).toLocaleString()} ${copied_rows === 1 ? 'row' : 'rows'} copied`
  if (copied) return `${rows}, now following changes`
  return copied_rows === null ? 'Waiting to be copied' : `${rows} so far`
}
