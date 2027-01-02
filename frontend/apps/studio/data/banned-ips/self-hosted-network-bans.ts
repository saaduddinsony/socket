import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { fetchHandler } from '@/data/fetchers'
import type { NetworkBan } from '@/lib/api/self-hosted/network-bans'
import { BASE_PATH } from '@/lib/constants'

export type NetworkBans = { banned: NetworkBan[]; coverage: string }

const bansKey = (projectRef?: string) => ['projects', projectRef, 'socket-network-bans']

async function request<T>(projectRef: string, method: string, body?: object, signal?: AbortSignal) {
  const response = await fetchHandler(
    `${BASE_PATH}/api/platform/projects/${projectRef}/network-bans`,
    {
      method,
      signal,
      ...(body && {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    }
  )
  const answer = await response.json().catch(() => null)
  // Only administrators see the bans; for anyone else there is nothing to show
  if (method === 'GET' && response.status === 403) return null
  if (!response.ok) {
    throw new Error(
      answer?.error?.message ?? answer?.message ?? `The server answered with ${response.status}`
    )
  }
  return answer as T
}

/** Addresses turned away at the gateway of a project. */
export const useNetworkBans = (projectRef?: string) => {
  const queryClient = useQueryClient()
  const onSettled = () => queryClient.invalidateQueries({ queryKey: bansKey(projectRef) })

  const query = useQuery<NetworkBans | null, Error>({
    queryKey: bansKey(projectRef),
    queryFn: ({ signal }) => request<NetworkBans>(projectRef!, 'GET', undefined, signal),
    enabled: !!projectRef,
  })
  const add = useMutation<{ warning?: string } | null, Error, { ip: string; note?: string }>({
    mutationFn: (ban) => request(projectRef!, 'POST', ban),
    onSettled,
  })
  const remove = useMutation<unknown, Error, string>({
    mutationFn: (cidr) => request(projectRef!, 'DELETE', { ips: [cidr] }),
    onSettled,
  })
  return { query, add, remove }
}
