import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { databaseKeys } from './keys'
import { fetchHandler } from '@/data/fetchers'
import type { PoolerSettings, PoolerStatus } from '@/lib/api/self-hosted/pooler'
import { BASE_PATH } from '@/lib/constants'

export const getPoolerUrl = (projectRef: string) =>
  `${BASE_PATH}/api/platform/database/${projectRef}/pooling`

const poolerKey = (projectRef?: string) => ['projects', projectRef, 'database', 'socket-pooler']

async function readJson(response: Response) {
  const body = await response.json().catch(() => null)
  if (!response.ok) {
    throw new Error(
      body?.message ?? body?.error?.message ?? `The server answered with ${response.status}`
    )
  }
  return body
}

/** The pooler Socket runs itself. `usePgbouncerConfigQuery` asks the hosted platform. */
export const useSelfHostedPoolerQuery = (projectRef?: string) =>
  useQuery<PoolerStatus, Error>({
    queryKey: poolerKey(projectRef),
    queryFn: async ({ signal }) => {
      const body = await readJson(await fetchHandler(getPoolerUrl(projectRef!), { signal }))
      return body.socket
    },
    enabled: !!projectRef,
    refetchInterval: (query) => (query.state.data?.state === 'starting' ? 2000 : 30_000),
  })

export type PoolerChange = { enabled: boolean; settings?: Partial<PoolerSettings> }

export const useSavePoolerMutation = (projectRef?: string) => {
  const queryClient = useQueryClient()
  return useMutation<PoolerStatus, Error, PoolerChange>({
    mutationFn: async (change) => {
      const body = await readJson(
        await fetchHandler(getPoolerUrl(projectRef!), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(change),
        })
      )
      return body.socket
    },
    onSuccess: (status) => queryClient.setQueryData(poolerKey(projectRef), status),
    onSettled: () => queryClient.invalidateQueries({ queryKey: poolerKey(projectRef) }),
  })
}
