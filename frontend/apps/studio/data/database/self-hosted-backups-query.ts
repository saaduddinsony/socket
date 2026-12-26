import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { databaseKeys } from './keys'
import { fetchHandler } from '@/data/fetchers'
import type { BackupStatus } from '@/lib/api/self-hosted/backups'
import { BASE_PATH } from '@/lib/constants'

const RUNNING_REFETCH_INTERVAL = 2000
const IDLE_REFETCH_INTERVAL = 60_000

export const getBackupsUrl = (projectRef: string) =>
  `${BASE_PATH}/api/platform/database/${projectRef}/backups`

async function readJson(response: Response) {
  const body = await response.json().catch(() => null)
  if (!response.ok) {
    throw new Error(body?.error?.message ?? `The server answered with ${response.status}`)
  }
  return body
}

/** Backups made by Socket itself. `useBackupsQuery` has only the Supabase fields. */
export const useSelfHostedBackupsQuery = (projectRef?: string) =>
  useQuery<BackupStatus, Error>({
    queryKey: [...databaseKeys.backups(projectRef), 'self-hosted'],
    queryFn: async ({ signal }) => {
      const body = await readJson(await fetchHandler(getBackupsUrl(projectRef!), { signal }))
      return body.socket
    },
    enabled: !!projectRef,
    refetchInterval: (query) =>
      query.state.data?.running ? RUNNING_REFETCH_INTERVAL : IDLE_REFETCH_INTERVAL,
  })

export const useCreateBackupMutation = (projectRef?: string) => {
  const queryClient = useQueryClient()
  return useMutation<void, Error>({
    mutationFn: async () => {
      await readJson(await fetchHandler(getBackupsUrl(projectRef!), { method: 'POST' }))
    },
    onSettled: () =>
      queryClient.invalidateQueries({
        queryKey: databaseKeys.backups(projectRef),
      }),
  })
}
