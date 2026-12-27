// What a day added up to, for the charts of a custom report. The figures are the ones the
// dashboard samples every minute and keeps for 7 days, so nothing is counted twice.

import type { ApiService, ApiServiceMetrics, MetricPoint } from './metrics.types'

const SERVICES: Record<string, ApiService[]> = {
  '': ['rest', 'auth', 'storage', 'realtime', 'ai'],
  rest_: ['rest'],
  auth_: ['auth'],
  storage_: ['storage'],
  realtime_: ['realtime'],
}
const VALUES: Record<string, { field: keyof ApiServiceMetrics; format: string }> = {
  requests: { field: 'requests', format: '' },
  egress: { field: 'bytesOut', format: 'bytes' },
  ingress: { field: 'bytesIn', format: 'bytes' },
}

const day = (at: string) => new Date(at).toISOString().slice(0, 10)

/** Undefined for a figure that Socket does not measure. */
export function readAttribute(attribute: string) {
  const match = /^total_(rest_|auth_|storage_|realtime_)?(requests|egress|ingress)$/.exec(attribute)
  return match ? { services: SERVICES[match[1] ?? ''], ...VALUES[match[2]] } : undefined
}

export function dailyStats(
  points: MetricPoint[],
  attribute: string,
  startDate: string,
  endDate: string
) {
  const wanted = readAttribute(attribute)
  const days = new Map<string, number>()
  for (const { at, api } of wanted ? points : []) {
    const date = day(at)
    if (!api || date < startDate || date > endDate) continue
    const value = wanted!.services.reduce(
      (sum, service) => sum + Number(api[service]?.[wanted!.field] ?? 0),
      0
    )
    days.set(date, (days.get(date) ?? 0) + value)
  }
  const values = [...days.values()]
  return {
    data: [...days].map(([period_start, value]) => ({
      period_start,
      [attribute]: value,
    })),
    format: wanted?.format ?? '',
    total: values.reduce((sum, value) => sum + value, 0),
    yAxisLimit: Math.max(0, ...values),
    hasNoData: values.length === 0,
  }
}
