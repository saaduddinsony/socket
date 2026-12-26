/** Shared by the API and the pages, so nothing here may need the server. */

export const METRIC_RANGES = {
  '60m': { label: 'Last 60 minutes', hours: 1, bucketSeconds: 60 },
  '3h': { label: 'Last 3 hours', hours: 3, bucketSeconds: 3 * 60 },
  '24h': { label: 'Last 24 hours', hours: 24, bucketSeconds: 20 * 60 },
  '7d': { label: 'Last 7 days', hours: 7 * 24, bucketSeconds: 2 * 60 * 60 },
} as const
export type MetricRange = keyof typeof METRIC_RANGES

export const API_SERVICES = ['rest', 'auth', 'storage', 'realtime', 'ai'] as const
export type ApiService = (typeof API_SERVICES)[number]

export type ApiServiceMetrics = {
  requests: number
  clientErrors: number
  serverErrors: number
  /** null when there was no request to time */
  averageMs: number | null
  bytesIn: number
  bytesOut: number
}

/** One moment in a chart. Whatever could not be measured is missing. */
export type MetricPoint = {
  at: string
  cpu?: { user: number; system: number; iowait: number }
  memory?: {
    total: number
    used: number
    cache: number
    swap: number
    committed: number
    commitLimit: number
  }
  disk?: { size: number; used: number }
  diskIo?: {
    readPerSecond: number
    writtenPerSecond: number
    busyPercent: number
  }
  database?: {
    sizeBytes: number
    walBytes: number
    connections: number
    maxConnections: number
  }
  api?: Partial<Record<ApiService, ApiServiceMetrics>>
}

export type Metrics = { from: string; to: string; points: MetricPoint[] }
