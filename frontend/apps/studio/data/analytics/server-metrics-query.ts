import { useQuery } from '@tanstack/react-query'

import { constructHeaders, fetchHandler } from '@/data/fetchers'
import type { Metrics, MetricRange } from '@/lib/api/self-hosted/metrics.types'
import { API_URL } from '@/lib/constants'
import { ResponseError } from '@/types'

const REFRESH_INTERVAL = 60 * 1000

export type AuthActivity = {
  totalUsers: number
  newUsers: number
  signIns: number
  activeUsers: number
  passwordResets: number
}
export type StorageUsage = {
  buckets: { name: string; files: number; bytes: number }[]
}
export type DatabaseSize = {
  sizeBytes: number
  largestTables: { schema: string; name: string; id: number; bytes: number }[]
}

async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await fetchHandler(`${API_URL}/platform/${path}`, {
    headers: await constructHeaders(),
    signal,
  })
  const body = await response.json()
  if (!response.ok) {
    throw new ResponseError(body?.error?.message ?? 'Something went wrong', response.status)
  }
  return body
}

function useMetricsPath<T>(name: string, projectRef: string | undefined, path: string) {
  return useQuery<T, ResponseError>({
    queryKey: ['projects', projectRef, 'server-metrics', name, path],
    queryFn: ({ signal }) => getJson<T>(path, signal),
    enabled: projectRef !== undefined,
    refetchInterval: REFRESH_INTERVAL,
  })
}

export const useServerMetricsQuery = (projectRef: string | undefined, range: MetricRange) =>
  useMetricsPath<Metrics>('all', projectRef, `projects/${projectRef}/metrics?range=${range}`)

export const useAuthActivityQuery = (projectRef: string | undefined, range: MetricRange) =>
  useMetricsPath<AuthActivity>(
    'auth',
    projectRef,
    `projects/${projectRef}/metrics/auth?range=${range}`
  )

export const useStorageUsageQuery = (projectRef: string | undefined) =>
  useMetricsPath<StorageUsage>('storage', projectRef, `projects/${projectRef}/metrics/storage`)

export const useDatabaseSizeQuery = (projectRef: string | undefined) =>
  useMetricsPath<DatabaseSize>(
    'database-size',
    projectRef,
    `database/${projectRef}/observability-stats`
  )
