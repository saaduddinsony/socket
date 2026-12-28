// Server functions of a self-hosted project: what the pages under /project/<ref>/functions read.

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import type { FunctionsStatus, InvokeResult } from '@/lib/api/self-hosted/functions/runner'
import type {
  FunctionDetail as StoredFunction,
  FunctionSchedule,
  FunctionStats,
  FunctionSummary,
  HourlyStats,
  SecretSummary,
  StoredLogLine,
} from '@/lib/api/self-hosted/functions/store'
import { BASE_PATH, IS_PLATFORM } from '@/lib/constants'

export type {
  FunctionSchedule,
  FunctionsStatus,
  FunctionStats,
  FunctionSummary,
  HourlyStats,
  InvokeResult,
  SecretSummary,
  StoredLogLine,
}

export type ListedFunction = FunctionSummary & { stats: FunctionStats | null; schedules: number }
/**
 * `waits_for_owner`: a version in PHP that no owner has let run yet (the edition for shared hosting).
 * `waiting` names that very version, so that nobody allows another one than they read.
 */
export type FunctionDetail = StoredFunction & { waits_for_owner?: boolean; waiting?: string }
/** `typescript` and `php`: what can run, in the edition for shared hosting */
export type ServiceStatus = FunctionsStatus & {
  project: string
  shared: boolean
  typescript?: boolean
  php?: boolean
}

const root = (ref: string) => `${BASE_PATH}/api/platform/functions/${ref}`
const item = (ref: string, slug: string) => `${root(ref)}/items/${encodeURIComponent(slug)}`

export const functionKeys = {
  all: (ref?: string) => ['self-hosted', 'functions', ref] as const,
  status: (ref?: string) => ['self-hosted', 'functions', ref, 'status'] as const,
  list: (ref?: string) => ['self-hosted', 'functions', ref, 'list'] as const,
  detail: (ref?: string, slug?: string) =>
    ['self-hosted', 'functions', ref, 'detail', slug] as const,
  logs: (ref?: string, slug?: string, filter?: unknown) =>
    ['self-hosted', 'functions', ref, 'logs', slug, filter] as const,
  schedules: (ref?: string, slug?: string) =>
    ['self-hosted', 'functions', ref, 'schedules', slug] as const,
  secrets: (ref?: string) => ['self-hosted', 'functions', ref, 'secrets'] as const,
  stats: (ref?: string) => ['self-hosted', 'functions', ref, 'stats'] as const,
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init)
  const body = await response.json().catch(() => null)
  if (!response.ok || !body) {
    throw new Error(body?.message ?? `The server answered ${response.status}`)
  }
  return body as T
}

const send = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
})

export function useFunctionsStatusQuery(ref?: string) {
  return useQuery({
    queryKey: functionKeys.status(ref),
    queryFn: () => request<ServiceStatus>(`${root(ref!)}/status`),
    enabled: !IS_PLATFORM && !!ref,
    // A service that is starting is asked again soon, a running one rarely
    refetchInterval: (query) => (query.state.data?.running ? 60_000 : 5000),
  })
}

export function useFunctionsQuery(ref?: string) {
  return useQuery({
    queryKey: functionKeys.list(ref),
    queryFn: () => request<{ functions: ListedFunction[] }>(`${root(ref!)}/items`),
    enabled: !IS_PLATFORM && !!ref,
    select: (data) => data.functions,
  })
}

export function useFunctionQuery(ref?: string, slug?: string) {
  return useQuery({
    queryKey: functionKeys.detail(ref, slug),
    queryFn: () => request<FunctionDetail>(item(ref!, slug!)),
    enabled: !IS_PLATFORM && !!ref && !!slug,
    retry: false,
    // The editor holds unsaved changes: never swap the files under it on a window focus
    refetchOnWindowFocus: false,
  })
}

export type FunctionChanges = {
  name?: string
  verify_jwt?: boolean
  entrypoint?: string
  files?: Record<string, string>
  /** The `waiting` of the version that an owner has read and lets run */
  allow?: string
}

export function useCreateFunctionMutation(ref?: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (variables: FunctionChanges & { slug: string }) =>
      request<FunctionDetail>(`${root(ref!)}/items`, send('POST', variables)),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: functionKeys.list(ref) }),
  })
}

export function useUpdateFunctionMutation(ref?: string, slug?: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (variables: FunctionChanges) =>
      request<FunctionDetail>(item(ref!, slug!), send('PATCH', variables)),
    onSuccess: (fn) => {
      queryClient.setQueryData(functionKeys.detail(ref, slug), fn)
      return queryClient.invalidateQueries({ queryKey: functionKeys.list(ref) })
    },
  })
}

/** Lets functions in PHP run, or no longer. Only in the edition for shared hosting, and only an owner may. */
export function usePhpFunctionsMutation(ref?: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (php: boolean) =>
      request<{ php: boolean }>(`${root(ref!)}/runtime`, send('PATCH', { php })),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: functionKeys.status(ref) }),
  })
}

export function useDeleteFunctionMutation(ref?: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (slug: string) => request<{ deleted: string }>(item(ref!, slug), send('DELETE')),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: functionKeys.list(ref) }),
  })
}

export type LogFilter = { level?: string; kind?: string; search?: string }

export function useFunctionLogsQuery(
  ref: string | undefined,
  slug: string | undefined,
  filter: LogFilter,
  { live }: { live: boolean }
) {
  return useQuery({
    queryKey: functionKeys.logs(ref, slug, filter),
    queryFn: () => {
      const params = new URLSearchParams({ limit: '200' })
      for (const [key, value] of Object.entries(filter)) if (value) params.set(key, value)
      return request<{ lines: StoredLogLine[] }>(`${item(ref!, slug!)}/logs?${params}`)
    },
    enabled: !IS_PLATFORM && !!ref && !!slug,
    select: (data) => data.lines,
    refetchInterval: live ? 3000 : false,
  })
}

export const getOlderLogs = (ref: string, slug: string, before: string, filter: LogFilter) => {
  const params = new URLSearchParams({ limit: '200', before })
  for (const [key, value] of Object.entries(filter)) if (value) params.set(key, value)
  return request<{ lines: StoredLogLine[] }>(`${item(ref, slug)}/logs?${params}`).then(
    (data) => data.lines
  )
}

export type InvokeRequest = {
  method: string
  path?: string
  headers?: Record<string, string>
  body?: string
  key: 'anon' | 'service' | 'none'
}

export function useInvokeFunctionMutation(ref?: string, slug?: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (variables: InvokeRequest) =>
      request<InvokeResult>(`${item(ref!, slug!)}/invoke`, send('POST', variables)),
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: ['self-hosted', 'functions', ref, 'logs', slug] }),
  })
}

export function useFunctionSchedulesQuery(ref?: string, slug?: string) {
  return useQuery({
    queryKey: functionKeys.schedules(ref, slug),
    queryFn: () => request<{ schedules: FunctionSchedule[] }>(`${item(ref!, slug!)}/schedules`),
    enabled: !IS_PLATFORM && !!ref && !!slug,
    select: (data) => data.schedules,
    refetchInterval: 30_000,
  })
}

export function useScheduleMutation(ref?: string, slug?: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (
      variables:
        | { action: 'create'; cron: string; body?: unknown }
        | { action: 'update'; id: string; cron?: string; body?: unknown; enabled?: boolean }
        | { action: 'delete'; id: string }
    ) => {
      const url = `${item(ref!, slug!)}/schedules`
      if (variables.action === 'create') {
        return request(url, send('POST', { cron: variables.cron, body: variables.body }))
      }
      if (variables.action === 'delete') return request(`${url}?id=${variables.id}`, send('DELETE'))
      const { action: _action, id, ...changes } = variables
      return request(`${url}?id=${id}`, send('PATCH', changes))
    },
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: functionKeys.schedules(ref, slug) }),
        queryClient.invalidateQueries({ queryKey: functionKeys.list(ref) }),
      ]),
  })
}

export function useFunctionSecretsQuery(ref?: string) {
  return useQuery({
    queryKey: functionKeys.secrets(ref),
    queryFn: () => request<{ secrets: SecretSummary[] }>(`${root(ref!)}/secrets`),
    enabled: !IS_PLATFORM && !!ref,
    select: (data) => data.secrets,
  })
}

export function useSecretsMutation(ref?: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (
      variables:
        | { action: 'set'; secrets: { name: string; value: string }[] }
        | { action: 'delete'; names: string[] }
    ) =>
      variables.action === 'set'
        ? request<{ secrets: SecretSummary[] }>(
            `${root(ref!)}/secrets`,
            send('POST', { secrets: variables.secrets })
          )
        : request<{ secrets: SecretSummary[] }>(
            `${root(ref!)}/secrets`,
            send('DELETE', { names: variables.names })
          ),
    onSuccess: (data) => queryClient.setQueryData(functionKeys.secrets(ref), data),
  })
}

export function useFunctionStatsQuery(ref?: string) {
  return useQuery({
    queryKey: functionKeys.stats(ref),
    queryFn: () =>
      request<{ functions: FunctionStats[]; hours: HourlyStats[] }>(`${root(ref!)}/stats`),
    enabled: !IS_PLATFORM && !!ref,
    refetchInterval: 60_000,
  })
}
