import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { useParams } from 'common'
import dayjs from 'dayjs'
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Pause,
  Play,
  RefreshCw,
  Search,
} from 'lucide-react'
import Link from 'next/link'
import { useRouter } from 'next/router'
import { Fragment, useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import {
  Button,
  cn,
  copyToClipboard,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input_Shadcn_,
  Select_Shadcn_,
  SelectContent_Shadcn_,
  SelectItem_Shadcn_,
  SelectTrigger_Shadcn_,
  SelectValue_Shadcn_,
} from 'ui'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import {
  barHeights,
  fetchLogs,
  LEVEL_LABELS,
  linesAsText,
  LOG_PERIODS,
  logsUrl,
  periodsWithin,
  serviceLabel,
  type LogBucket,
  type LogLevel,
  type LogLine,
  type LogPeriod,
  type LogsStatus,
} from './Logs.utils'
import AlertError from '@/components/ui/AlertError'

const PAGE = 100
const LIVE_EVERY = 5000

type ChartAnswer = { status: LogsStatus; services: string[]; step: number; buckets: LogBucket[] }
type LinesAnswer = { lines: LogLine[]; complete: boolean }

const LEVEL_STYLES: Record<LogLevel, string> = {
  error: 'text-destructive',
  warn: 'text-warning',
  info: 'text-foreground-light',
  debug: 'text-foreground-lighter',
}

function useDebounced<T>(value: T, delay: number) {
  const [debounced, setDebounced] = useState(value)
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delay)
    return () => clearTimeout(timer)
  }, [value, delay])
  return debounced
}

export const LogsExplorer = () => {
  const { ref } = useParams()
  const projectRef = ref ?? 'default'

  const [period, setPeriod] = useState<LogPeriod>('1h')
  const [services, setServices] = useState<string[]>([])
  const [levels, setLevels] = useState<LogLevel[]>([])
  const [searchText, setSearchText] = useState('')
  const [live, setLive] = useState(false)
  const [open, setOpen] = useState<string | null>(null)
  // The end of the period. It only moves on a refresh, so that paging stays in place.
  const [until, setUntil] = useState(() => new Date().toISOString())

  const search = useDebounced(searchText, 400)

  // A link from the Issues list opens the logs of one service, or its errors
  const router = useRouter()
  const { service: serviceInAddress, level: levelInAddress } = router.query
  useEffect(() => {
    if (
      typeof serviceInAddress === 'string' &&
      /^[a-z0-9][a-z0-9_-]{0,40}$/.test(serviceInAddress)
    ) {
      setServices([serviceInAddress])
    }
    if (typeof levelInAddress === 'string' && levelInAddress in LEVEL_LABELS) {
      setLevels([levelInAddress as LogLevel])
    }
  }, [serviceInAddress, levelInAddress])

  useEffect(() => {
    if (!live) return
    const timer = setInterval(() => setUntil(new Date().toISOString()), LIVE_EVERY)
    return () => clearInterval(timer)
  }, [live])

  const query = useMemo(
    () => ({
      services,
      levels,
      search,
      from: new Date(Date.parse(until) - LOG_PERIODS[period].seconds * 1000).toISOString(),
      to: until,
    }),
    [services, levels, search, period, until]
  )

  const chart = useQuery({
    queryKey: ['projects', projectRef, 'socket-logs', 'chart', query],
    queryFn: ({ signal }) => fetchLogs<ChartAnswer>(logsUrl(projectRef, 'chart', query), signal),
    placeholderData: (previous) => previous,
  })

  const status = chart.data?.status
  const available = status?.available !== false

  const lines = useInfiniteQuery({
    queryKey: ['projects', projectRef, 'socket-logs', 'lines', query],
    queryFn: ({ signal, pageParam }) =>
      fetchLogs<LinesAnswer>(
        logsUrl(projectRef, 'lines', { ...query, before: pageParam, limit: PAGE }),
        signal
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) =>
      last.complete || last.lines.length === 0 ? undefined : last.lines[last.lines.length - 1].time,
    enabled: available && chart.isSuccess,
    placeholderData: (previous) => previous,
  })

  const allLines = useMemo(
    () => lines.data?.pages.flatMap((page) => page.lines) ?? [],
    [lines.data]
  )
  const bars = useMemo(() => barHeights(chart.data?.buckets ?? []), [chart.data])
  const total = useMemo(() => bars.reduce((sum, bar) => sum + bar.total, 0), [bars])
  const knownServices = useMemo(
    () => [...new Set([...(chart.data?.services ?? []), ...services])].sort(),
    [chart.data, services]
  )
  const retentionDays = status?.retentionDays ?? 7
  const periods = periodsWithin(retentionDays)

  const refresh = () => setUntil(new Date().toISOString())
  const toggle = <T,>(list: T[], value: T) =>
    list.includes(value) ? list.filter((entry) => entry !== value) : [...list, value]

  const copy = (text: string, what: string) =>
    copyToClipboard(text, () => toast.success(`${what} copied`))

  return (
    <div className="flex flex-col gap-5 px-5 py-6 mx-auto w-full max-w-7xl">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl">Logs</h1>
          <p className="text-sm text-foreground-light mt-1">
            What every service of this project wrote, newest first. Keys, tokens and passwords are
            removed before a line is kept.
          </p>
        </div>
        {ref && available && !chart.isPending && (
          <Button asChild type="default" iconRight={<ArrowUpRight />}>
            <Link href={`/project/${ref}/logs/destinations`}>Send to other tools</Link>
          </Button>
        )}
      </div>

      {chart.isError ? (
        <AlertError error={chart.error} subject="Failed to retrieve the logs" />
      ) : chart.isPending ? (
        <GenericSkeletonLoader />
      ) : !available ? (
        <div className="flex flex-col items-center gap-3 rounded-3xl border border-default bg-surface-100 px-6 py-16 text-center">
          <p className="text-sm font-medium text-foreground">Logs are not kept on this server</p>
          <p className="max-w-lg text-sm text-foreground-light">{status?.reason}</p>
        </div>
      ) : (
        <>
          {status?.note && (
            <p className="rounded-xl border border-default bg-surface-100 px-4 py-3 text-sm text-foreground-light">
              {status.note}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-48 flex-1">
              <Search
                size={14}
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-foreground-lighter"
              />
              <Input_Shadcn_
                value={searchText}
                onChange={(event) => setSearchText(event.target.value)}
                placeholder="Search the text of the lines"
                aria-label="Search logs"
                className="h-[26px] pl-8 text-xs"
              />
            </div>

            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button type="default" size="tiny" iconRight={<ChevronDown />}>
                  {services.length === 0
                    ? 'All services'
                    : services.length === 1
                      ? serviceLabel(services[0])
                      : `${services.length} services`}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-56">
                {knownServices.length === 0 && (
                  <p className="px-2 py-1.5 text-xs text-foreground-lighter">
                    No service wrote anything in this period
                  </p>
                )}
                {knownServices.map((service) => (
                  <DropdownMenuCheckboxItem
                    key={service}
                    checked={services.includes(service)}
                    onCheckedChange={() => setServices((current) => toggle(current, service))}
                    onSelect={(event) => event.preventDefault()}
                  >
                    {serviceLabel(service)}
                    {serviceLabel(service) !== service && (
                      <span className="ml-2 font-mono text-foreground-lighter">{service}</span>
                    )}
                  </DropdownMenuCheckboxItem>
                ))}
                {services.length > 0 && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onSelect={() => setServices([])}>
                      All services
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>

            <div className="flex items-center gap-1" role="group" aria-label="Levels">
              {(Object.keys(LEVEL_LABELS) as LogLevel[]).map((level) => {
                const active = levels.includes(level)
                return (
                  <Button
                    key={level}
                    type={active ? 'primary' : 'default'}
                    size="tiny"
                    aria-pressed={active}
                    icon={active ? <Check /> : undefined}
                    onClick={() => setLevels((current) => toggle(current, level))}
                  >
                    {LEVEL_LABELS[level]}
                  </Button>
                )
              })}
            </div>

            <div className="ml-auto flex items-center gap-2">
              <Select_Shadcn_
                value={period}
                onValueChange={(value) => {
                  setPeriod(value as LogPeriod)
                  refresh()
                }}
              >
                <SelectTrigger_Shadcn_ size="tiny" className="w-40" aria-label="Period">
                  <SelectValue_Shadcn_ />
                </SelectTrigger_Shadcn_>
                <SelectContent_Shadcn_>
                  {periods.map((value) => (
                    <SelectItem_Shadcn_ key={value} value={value}>
                      {LOG_PERIODS[value].label}
                    </SelectItem_Shadcn_>
                  ))}
                </SelectContent_Shadcn_>
              </Select_Shadcn_>
              <Button
                type="default"
                size="tiny"
                aria-pressed={live}
                icon={live ? <Pause /> : <Play />}
                onClick={() => {
                  setLive((current) => !current)
                  refresh()
                }}
              >
                {live ? 'Pause' : 'Live'}
              </Button>
              <Button
                type="default"
                size="tiny"
                className="px-1.5"
                icon={<RefreshCw />}
                aria-label="Refresh"
                loading={chart.isFetching || lines.isFetching}
                onClick={refresh}
              />
            </div>
          </div>

          <div className="rounded-3xl border border-default bg-surface-100 px-5 py-4">
            <div className="flex items-baseline justify-between gap-4">
              <p className="text-sm text-foreground-light">
                <span className="text-foreground">{total.toLocaleString()}</span>{' '}
                {total === 1 ? 'line' : 'lines'}
              </p>
              <p className="text-xs text-foreground-lighter">
                {dayjs(query.from).format('MMM D, HH:mm')} to{' '}
                {dayjs(query.to).format('MMM D, HH:mm')}
              </p>
            </div>
            <div className="mt-3 flex h-16 items-end gap-px" aria-hidden={total === 0}>
              {bars.map((bar) => (
                <div
                  key={bar.time}
                  className="flex h-full min-w-0 flex-1 items-end"
                  title={`${dayjs(bar.time).format('MMM D, HH:mm:ss')}: ${bar.total.toLocaleString()} lines, ${bar.errors.toLocaleString()} errors, ${bar.warnings.toLocaleString()} warnings`}
                >
                  <div
                    className="flex w-full flex-col-reverse overflow-hidden rounded-sm bg-foreground-muted"
                    style={{ height: `${bar.height}%` }}
                  >
                    <div
                      className="w-full bg-destructive-600"
                      style={{ height: `${bar.errorShare}%` }}
                    />
                    <div
                      className="w-full bg-warning-600"
                      style={{ height: `${bar.warningShare}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>

          {lines.isError ? (
            <AlertError error={lines.error} subject="Failed to retrieve the log lines" />
          ) : lines.isPending ? (
            <GenericSkeletonLoader />
          ) : allLines.length === 0 ? (
            <div className="flex flex-col items-center gap-2 rounded-3xl border border-default bg-surface-100 px-6 py-14 text-center">
              <p className="text-sm font-medium text-foreground">No lines match</p>
              <p className="max-w-md text-sm text-foreground-light">
                {status?.collecting === false
                  ? 'Collecting logs is turned off on this server (SOCKET_LOGS=off in the .env file).'
                  : 'Nothing was written in this period with these filters. Try a longer period, or wait a few seconds after starting the server: lines arrive about two seconds after they are written.'}
              </p>
            </div>
          ) : (
            <div className="overflow-hidden rounded-3xl border border-default bg-surface-100">
              <div className="flex items-center justify-between gap-3 border-b border-default px-5 py-2.5">
                <p className="text-xs text-foreground-lighter">
                  Showing the newest {allLines.length.toLocaleString()}
                </p>
                <Button
                  type="text"
                  size="tiny"
                  icon={<Copy />}
                  onClick={() => copy(linesAsText(allLines), 'Lines')}
                >
                  Copy these lines
                </Button>
              </div>
              <ul className="divide-y divide-border font-mono text-xs">
                {allLines.map((line) => {
                  const isOpen = open === line.id
                  return (
                    <li key={line.id}>
                      <button
                        type="button"
                        aria-expanded={isOpen}
                        onClick={() => setOpen(isOpen ? null : line.id)}
                        className={cn(
                          'flex w-full items-start gap-3 px-5 py-1.5 text-left hover:bg-surface-200',
                          isOpen && 'bg-surface-200'
                        )}
                      >
                        <ChevronRight
                          size={12}
                          className={cn(
                            'mt-0.5 shrink-0 text-foreground-lighter transition-transform',
                            isOpen && 'rotate-90'
                          )}
                        />
                        {/* One row on a wide screen; on a phone the message goes below */}
                        <span className="flex min-w-0 flex-1 flex-wrap gap-x-3 gap-y-0.5 md:grid md:grid-cols-[9.5rem_7rem_3.5rem_1fr]">
                          <span className="whitespace-nowrap text-foreground-lighter">
                            {dayjs(line.time).format('MMM D HH:mm:ss.SSS')}
                          </span>
                          <span className="truncate text-foreground-light">
                            {serviceLabel(line.service)}
                          </span>
                          <span className={cn('uppercase', LEVEL_STYLES[line.level])}>
                            {line.level}
                          </span>
                          <span
                            className={cn(
                              'w-full min-w-0 text-foreground md:w-auto',
                              isOpen ? 'whitespace-pre-wrap break-words' : 'truncate'
                            )}
                          >
                            {line.message}
                          </span>
                        </span>
                      </button>
                      {isOpen && (
                        <div className="border-t border-default bg-surface-75 px-5 py-3">
                          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
                            <dt className="text-foreground-lighter">time</dt>
                            <dd className="break-all text-foreground-light">{line.time}</dd>
                            <dt className="text-foreground-lighter">service</dt>
                            <dd className="break-all text-foreground-light">{line.service}</dd>
                            {Object.entries(line.fields).map(([name, value]) => (
                              <Fragment key={name}>
                                <dt className="text-foreground-lighter">{name}</dt>
                                <dd className="break-all text-foreground-light">{value}</dd>
                              </Fragment>
                            ))}
                          </dl>
                          <Button
                            type="default"
                            size="tiny"
                            className="mt-3 font-sans"
                            icon={<Copy />}
                            onClick={() => copy(JSON.stringify(line, null, 2), 'Line')}
                          >
                            Copy as JSON
                          </Button>
                        </div>
                      )}
                    </li>
                  )
                })}
              </ul>
              {lines.hasNextPage && (
                <div className="flex justify-center border-t border-default px-5 py-3">
                  <Button
                    type="default"
                    size="tiny"
                    loading={lines.isFetchingNextPage}
                    onClick={() => lines.fetchNextPage()}
                  >
                    Load older lines
                  </Button>
                </div>
              )}
            </div>
          )}

          <p className="text-xs text-foreground-lighter">
            Lines are deleted after {retentionDays} {retentionDays === 1 ? 'day' : 'days'}. To keep
            them for longer or shorter, set SOCKET_LOG_RETENTION_DAYS in the server's .env file and
            run <span className="font-mono">docker compose up -d</span>.
          </p>
        </>
      )}
    </div>
  )
}
