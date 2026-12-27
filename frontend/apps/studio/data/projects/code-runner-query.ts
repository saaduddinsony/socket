import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { projectKeys } from './keys'
import { fetchHandler } from '@/data/fetchers'
import type { CodeRunnerStatus } from '@/lib/api/self-hosted/code-runner'
import { BASE_PATH } from '@/lib/constants'

const runnerUrl = (ref: string) => `${BASE_PATH}/api/platform/projects/${ref}/code-runner`
const runnerKey = (ref?: string) => [...projectKeys.detail(ref), 'code-runner']

async function readJson(response: Response) {
  const body = await response.json().catch(() => null)
  if (!response.ok) {
    throw new Error(body?.message ?? body?.error?.message ?? `The server answered ${response.status}`)
  }
  return body
}

/** Self-hosted: whether agents of this project may run programs. */
export const useCodeRunnerQuery = (ref?: string, { enabled = true } = {}) =>
  useQuery<CodeRunnerStatus, Error>({
    queryKey: runnerKey(ref),
    queryFn: async ({ signal }) => readJson(await fetchHandler(runnerUrl(ref!), { signal })),
    enabled: enabled && !!ref,
    refetchInterval: (query) => (query.state.data?.state === 'starting' ? 1500 : 60_000),
  })

export const useCodeRunnerMutation = (ref?: string) => {
  const queryClient = useQueryClient()
  return useMutation<CodeRunnerStatus, Error, boolean>({
    mutationFn: async (enabled) =>
      readJson(
        await fetchHandler(runnerUrl(ref!), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled }),
        })
      ),
    onSuccess: (data) => queryClient.setQueryData(runnerKey(ref), data),
    onSettled: () => queryClient.invalidateQueries({ queryKey: runnerKey(ref) }),
  })
}
