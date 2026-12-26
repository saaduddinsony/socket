import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import type { UpdateJob, UpdateStatus } from '@/lib/api/self-hosted/updates'
import { BASE_PATH, IS_PLATFORM } from '@/lib/constants'

export type { UpdateJob, UpdateStatus }

export const updateKeys = {
  status: () => ['self-hosted', 'updates'] as const,
}

const endpoint = `${BASE_PATH}/api/self-hosted/updates`

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init)
  const body = await response.json().catch(() => null)
  if (!response.ok || !body) {
    throw new Error(body?.message ?? `The server answered ${response.status}`)
  }
  return body as T
}

export const getUpdateStatus = (refresh = false) =>
  request<UpdateStatus>(refresh ? `${endpoint}?refresh=true` : endpoint)

/**
 * The installed version, the newest release and a running update.
 * @param watch Ask again every few seconds: the page that shows an update's progress.
 */
export function useUpdateStatusQuery({ watch = false }: { watch?: boolean } = {}) {
  return useQuery({
    queryKey: updateKeys.status(),
    queryFn: () => getUpdateStatus(),
    enabled: !IS_PLATFORM,
    staleTime: watch ? 0 : 30 * 60 * 1000,
    // Studio restarts during an update, so failed requests are expected and not final
    retry: watch ? false : 1,
    refetchInterval: watch
      ? (query) => (query.state.data?.job.state === 'running' || query.state.error ? 3000 : false)
      : false,
  })
}

export function useCheckForUpdatesMutation() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: () => getUpdateStatus(true),
    onSuccess: (status) => queryClient.setQueryData(updateKeys.status(), status),
  })
}

export function useInstallUpdateMutation() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (variables: { version: string; backup: boolean }) =>
      request<{ job: UpdateJob }>(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(variables),
      }),
    onSuccess: ({ job }) => {
      queryClient.setQueryData<UpdateStatus>(updateKeys.status(), (status) =>
        status ? { ...status, job } : status
      )
    },
  })
}
