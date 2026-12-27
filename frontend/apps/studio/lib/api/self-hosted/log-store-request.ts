import type { LogFilter } from './log-store'

type Query = Partial<Record<string, string | string[]>>

const one = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value)
const list = (value: string | string[] | undefined) =>
  (one(value) ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)

const MAX_PERIOD = 31 * 24 * 60 * 60 * 1000

/** Reads the filter of a logs request. The project is the one in the route's address. */
export function readLogFilter(query: Query): LogFilter {
  const projectRef = one(query.ref)
  if (!projectRef) throw new Error('The project is missing')
  const to = one(query.to) ? new Date(one(query.to)!) : new Date()
  const from = one(query.from)
    ? new Date(one(query.from)!)
    : new Date(to.getTime() - 60 * 60 * 1000)
  if (Number.isNaN(to.getTime()) || Number.isNaN(from.getTime())) {
    throw new Error('from and to must be times')
  }
  if (from >= to) throw new Error('from must be before to')
  if (to.getTime() - from.getTime() > MAX_PERIOD)
    throw new Error('The period is longer than 31 days')
  return {
    projectRef,
    services: list(query.service),
    levels: list(query.level),
    search: one(query.search),
    from: from.toISOString(),
    to: to.toISOString(),
    before: one(query.before) || undefined,
  }
}
