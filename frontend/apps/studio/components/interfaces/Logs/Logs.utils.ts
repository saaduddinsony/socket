import type { LogBucket, LogLevel, LogLine, LogsStatus } from '@/lib/api/self-hosted/log-store'

export type { LogBucket, LogLevel, LogLine, LogsStatus }

export const LOG_PERIODS = {
  '15m': { label: 'Last 15 minutes', seconds: 15 * 60 },
  '1h': { label: 'Last hour', seconds: 60 * 60 },
  '3h': { label: 'Last 3 hours', seconds: 3 * 60 * 60 },
  '24h': { label: 'Last 24 hours', seconds: 24 * 60 * 60 },
  '3d': { label: 'Last 3 days', seconds: 3 * 24 * 60 * 60 },
  '7d': { label: 'Last 7 days', seconds: 7 * 24 * 60 * 60 },
  '30d': { label: 'Last 30 days', seconds: 30 * 24 * 60 * 60 },
} as const

export type LogPeriod = keyof typeof LOG_PERIODS

/** The periods worth offering on a server that deletes logs after `retentionDays`. */
export function periodsWithin(retentionDays: number): LogPeriod[] {
  const all = Object.keys(LOG_PERIODS) as LogPeriod[]
  const kept = all.filter((period) => LOG_PERIODS[period].seconds <= retentionDays * 86400)
  // Always one that reaches the oldest line
  const next = all[kept.length]
  return next && LOG_PERIODS[kept[kept.length - 1]]?.seconds < retentionDays * 86400
    ? [...kept, next]
    : kept
}

const SERVICE_LABELS: Record<string, string> = {
  kong: 'API gateway',
  db: 'Database',
  auth: 'Auth',
  rest: 'Data API',
  storage: 'Storage',
  imgproxy: 'Image resizing',
  realtime: 'Realtime',
  meta: 'Schema service',
  studio: 'Dashboard',
  provisioner: 'Project helper',
  'project-api': 'AI service',
  'project-worker': 'AI worker',
  redis: 'Cache',
}

export const serviceLabel = (service: string) => SERVICE_LABELS[service] ?? service

export const LEVEL_LABELS: Record<LogLevel, string> = {
  error: 'Errors',
  warn: 'Warnings',
  info: 'Info',
  debug: 'Debug',
}

export type LogQuery = {
  services: string[]
  levels: string[]
  search: string
  from: string
  to: string
  before?: string
  limit?: number
}

export function logsUrl(ref: string, part: 'lines' | 'chart', query: LogQuery) {
  const params = new URLSearchParams({ from: query.from, to: query.to })
  if (query.services.length) params.set('service', query.services.join(','))
  if (query.levels.length) params.set('level', query.levels.join(','))
  if (query.search.trim()) params.set('search', query.search.trim())
  if (query.before) params.set('before', query.before)
  if (query.limit) params.set('limit', String(query.limit))
  const path = part === 'chart' ? '/chart' : ''
  return `/api/platform/projects/${encodeURIComponent(ref)}/logs${path}?${params}`
}

export async function fetchLogs<T>(url: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal })
  const body = await response.json().catch(() => null)
  if (!response.ok) {
    throw new Error(
      body?.error?.message ?? body?.message ?? `The server answered ${response.status}`
    )
  }
  return body as T
}

/** Bar heights in percent of the tallest bar: the whole bar, and its error and warning parts. */
export function barHeights(buckets: LogBucket[]) {
  const max = Math.max(1, ...buckets.map((bucket) => bucket.total))
  return buckets.map((bucket) => ({
    ...bucket,
    // A bar with anything in it stays visible
    height: bucket.total === 0 ? 0 : Math.max(4, Math.round((bucket.total / max) * 100)),
    errorShare: bucket.total === 0 ? 0 : (bucket.errors / bucket.total) * 100,
    warningShare: bucket.total === 0 ? 0 : (bucket.warnings / bucket.total) * 100,
  }))
}

export function linesAsText(lines: LogLine[]) {
  return lines
    .map((line) => `${line.time} ${line.service} ${line.level.toUpperCase()} ${line.message}`)
    .join('\n')
}
