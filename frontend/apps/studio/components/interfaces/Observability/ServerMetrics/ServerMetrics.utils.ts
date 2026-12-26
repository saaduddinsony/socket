import type {
  ApiService,
  ApiServiceMetrics,
  MetricPoint,
} from '@/lib/api/self-hosted/metrics.types'
import { formatBytes } from '@/lib/helpers'

export const formatCount = (value: number) =>
  value.toLocaleString(undefined, { maximumFractionDigits: 0 })
export const formatPercent = (value: number) => `${value.toFixed(1)}%`
export const formatMs = (value: number) =>
  value >= 1000 ? `${(value / 1000).toFixed(2)} s` : `${value.toFixed(value < 10 ? 1 : 0)} ms`
export const formatSize = (value: number) => (value < 1 ? '0 KB' : formatBytes(value, 1))
export const formatRate = (value: number) => `${formatSize(value)}/s`

/** Adds services up. undefined means that nothing was counted, which is not the same as 0. */
export function sumServices(
  api: MetricPoint['api'],
  services: readonly ApiService[]
): ApiServiceMetrics | undefined {
  if (!api) return undefined
  return addUp(services.map((service) => api[service]))
}

export function addUp(items: (ApiServiceMetrics | undefined)[]): ApiServiceMetrics | undefined {
  const known = items.filter((item) => item !== undefined)
  if (known.length === 0) return undefined

  const total = (read: (item: ApiServiceMetrics) => number) =>
    known.reduce((sum, item) => sum + read(item), 0)
  const timed = known.filter((item) => item.averageMs !== null)
  const timedRequests = timed.reduce((sum, item) => sum + item.requests, 0)

  return {
    requests: total((item) => item.requests),
    clientErrors: total((item) => item.clientErrors),
    serverErrors: total((item) => item.serverErrors),
    // Weighted, so that one slow request does not count as much as a thousand fast ones
    averageMs:
      timedRequests > 0
        ? timed.reduce((sum, item) => sum + item.averageMs! * item.requests, 0) / timedRequests
        : null,
    bytesIn: total((item) => item.bytesIn),
    bytesOut: total((item) => item.bytesOut),
  }
}
