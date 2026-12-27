import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { databaseKeys } from './keys'
import { fetchHandler } from '@/data/fetchers'
import type { PostgresCheck, PostgresVersionStatus } from '@/lib/api/self-hosted/postgres-version'
import { BASE_PATH } from '@/lib/constants'

const url = (projectRef: string) => `${BASE_PATH}/api/platform/projects/${projectRef}/postgres`
const key = (projectRef?: string) => ['projects', projectRef, 'database', 'postgres-version']

async function readJson(response: Response) {
  const body = await response.json().catch(() => null)
  if (!response.ok) {
    throw new Error(
      body?.message ?? body?.error?.message ?? `The server answered with ${response.status}`
    )
  }
  return body
}

export const usePostgresVersionQuery = (projectRef?: string) =>
  useQuery<PostgresVersionStatus, Error>({
    queryKey: key(projectRef),
    queryFn: async ({ signal }) =>
      readJson(await fetchHandler(url(projectRef!), { signal })) as Promise<PostgresVersionStatus>,
    enabled: !!projectRef,
    // A move of the default project takes the database away from under the dashboard for a
    // moment. The last answer stays on the page, and it asks until there is a new one.
    refetchInterval: (query) =>
      query.state.data?.busy || query.state.error ? 1500 : 60_000,
    retry: false,
  })

const send = async (projectRef: string, body: unknown) =>
  readJson(
    await fetchHandler(url(projectRef), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  )

export const usePostgresCheckMutation = (projectRef?: string) => {
  const queryClient = useQueryClient()
  return useMutation<PostgresCheck, Error, void>({
    mutationFn: () => send(projectRef!, { action: 'check' }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: key(projectRef) }),
  })
}

export type PostgresAction = 'move' | 'undo' | 'remove-copy'

export const usePostgresActionMutation = (projectRef?: string) => {
  const queryClient = useQueryClient()
  return useMutation<unknown, Error, PostgresAction>({
    mutationFn: (action) => send(projectRef!, { action, confirm: projectRef }),
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: key(projectRef) })
      queryClient.invalidateQueries({ queryKey: databaseKeys.backups(projectRef) })
    },
  })
}
