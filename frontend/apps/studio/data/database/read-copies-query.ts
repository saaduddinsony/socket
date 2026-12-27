import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { fetchHandler } from '@/data/fetchers'
import type { CopyList } from '@/lib/api/self-hosted/copies'
import { BASE_PATH, IS_PLATFORM } from '@/lib/constants'

export type { CopyList, ReadCopy } from '@/lib/api/self-hosted/copies'

const endpoint = (projectRef: string) => `${BASE_PATH}/api/platform/projects/${projectRef}/copies`
const copiesKey = (projectRef?: string) => ['projects', projectRef, 'database', 'read-copies']

async function readJson<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => null)
  if (!response.ok || !body) {
    throw new Error(body?.message ?? `The server answered with ${response.status}`)
  }
  return body as T
}

/** Each answer is measured when it is asked: faster while a copy is on its way. */
export const useReadCopiesQuery = (projectRef?: string) =>
  useQuery<CopyList, Error>({
    queryKey: copiesKey(projectRef),
    queryFn: async ({ signal }) => readJson(await fetchHandler(endpoint(projectRef!), { signal })),
    enabled: !!projectRef && !IS_PLATFORM,
    refetchInterval: (query) => ((query.state.data?.copies.length ?? 0) > 0 ? 5000 : 30_000),
  })

function useCopyMutation<T>(
  projectRef: string | undefined,
  send: (variables: T) => { url: string; init: RequestInit }
) {
  const queryClient = useQueryClient()
  return useMutation<unknown, Error, T>({
    mutationFn: async (variables) => {
      const { url, init } = send(variables)
      return readJson(
        await fetchHandler(url, { ...init, headers: { 'Content-Type': 'application/json' } })
      )
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: copiesKey(projectRef) }),
  })
}

export const useCreateCopyMutation = (projectRef?: string) =>
  useCopyMutation<{ server: string }>(projectRef, (variables) => ({
    url: endpoint(projectRef!),
    init: { method: 'POST', body: JSON.stringify(variables) },
  }))

export const useRemakeCopyMutation = (projectRef?: string) =>
  useCopyMutation<{ id: string }>(projectRef, ({ id }) => ({
    url: `${endpoint(projectRef!)}/${id}`,
    init: { method: 'POST' },
  }))

export const useRemoveCopyMutation = (projectRef?: string) =>
  useCopyMutation<{ id: string }>(projectRef, ({ id }) => ({
    url: `${endpoint(projectRef!)}/${id}`,
    init: { method: 'DELETE' },
  }))
