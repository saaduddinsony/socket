import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import type {
  ClusterServer,
  JoinInstructions,
  ServerHealth,
  ServerList,
  ServerState,
} from '@/lib/api/self-hosted/cluster'
import { BASE_PATH, IS_PLATFORM } from '@/lib/constants'

export type { ClusterServer, JoinInstructions, ServerHealth, ServerList, ServerState }

export const serverKeys = {
  list: () => ['self-hosted', 'servers'] as const,
}

const endpoint = `${BASE_PATH}/api/self-hosted/servers`

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init)
  const body = await response.json().catch(() => null)
  if (!response.ok || !body) {
    throw new Error(body?.message ?? `The server answered ${response.status}`)
  }
  return body as T
}

const send = <T>(url: string, method: string, body?: unknown) =>
  request<T>(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })

/** Every server of this Socket with its measured health. Asked again every 10 seconds. */
export function useServersQuery({ enabled = true }: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: serverKeys.list(),
    queryFn: () => request<ServerList>(endpoint),
    enabled: enabled && !IS_PLATFORM,
    refetchInterval: 10000,
    staleTime: 5000,
  })
}

export type AddServerVariables = {
  name: string
  location?: string
  coordinates?: string
  hub?: string
}

export function useAddServerMutation() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (variables: AddServerVariables) =>
      send<JoinInstructions>(endpoint, 'POST', variables),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: serverKeys.list() }),
  })
}

export function useReconnectServerMutation() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, hub }: { id: string; hub?: string }) =>
      send<JoinInstructions>(`${endpoint}/${id}/token`, 'POST', { hub }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: serverKeys.list() }),
  })
}

export function useUpdateServerMutation() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({
      id,
      ...changes
    }: {
      id: string
      name?: string
      location?: string
      coordinates?: string
    }) => send<ClusterServer>(`${endpoint}/${id}`, 'PATCH', changes),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: serverKeys.list() }),
  })
}

export function useRemoveServerMutation() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id }: { id: string }) => send<{ removed: boolean }>(`${endpoint}/${id}`, 'DELETE'),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: serverKeys.list() }),
  })
}
