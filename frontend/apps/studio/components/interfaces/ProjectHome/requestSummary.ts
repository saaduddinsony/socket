import {
  addUp,
  formatCount,
  formatPercent,
  sumServices,
} from '@/components/interfaces/Observability/ServerMetrics/ServerMetrics.utils'
import {
  API_SERVICES,
  type ApiService,
  type Metrics,
} from '@/lib/api/self-hosted/metrics.types'

/** Shown wherever nothing was measured, so that "no data" never reads as "0". */
export const NOT_MEASURED = '–'

export type RequestCard = { requests: string; warnings: string; errors: string }

export type RequestSummary = {
  totalRequests: string
  successRate: string
  gateway: RequestCard
  storage: RequestCard
  realtime: RequestCard
  dataApi: RequestCard
}

const EMPTY_CARD: RequestCard = {
  requests: NOT_MEASURED,
  warnings: NOT_MEASURED,
  errors: NOT_MEASURED,
}

/**
 * The request numbers on the project's home page, from what the API gateway counted.
 * Rejected requests (4xx) are the warnings and server errors (5xx) are the errors.
 */
export function summarizeRequests(metrics: Metrics | undefined | null): RequestSummary {
  const points = metrics?.points ?? []
  const totalOf = (services: readonly ApiService[]) =>
    addUp(points.map(({ api }) => sumServices(api, services)))

  const card = (services: readonly ApiService[]): RequestCard => {
    const total = totalOf(services)
    if (!total) return EMPTY_CARD
    return {
      requests: formatCount(total.requests),
      warnings: formatCount(total.clientErrors),
      errors: formatCount(total.serverErrors),
    }
  }

  const all = totalOf(API_SERVICES)
  const answered = all ? all.requests - all.clientErrors - all.serverErrors : 0

  return {
    totalRequests: all ? formatCount(all.requests) : NOT_MEASURED,
    // A rate over no requests would be a made-up number
    successRate:
      all && all.requests > 0
        ? formatPercent((Math.max(answered, 0) / all.requests) * 100)
        : NOT_MEASURED,
    gateway: card(API_SERVICES),
    storage: card(['storage']),
    realtime: card(['realtime']),
    dataApi: card(['rest']),
  }
}
