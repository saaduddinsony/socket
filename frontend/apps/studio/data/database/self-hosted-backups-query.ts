import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { databaseKeys } from './keys'
import { fetchHandler } from '@/data/fetchers'
import type { BackupStatus, OffsiteInput, OffsiteStatus } from '@/lib/api/self-hosted/backups'
import { BASE_PATH } from '@/lib/constants'

const RUNNING_REFETCH_INTERVAL = 1500
const IDLE_REFETCH_INTERVAL = 60_000

export const getBackupsUrl = (projectRef: string) =>
  `${BASE_PATH}/api/platform/database/${projectRef}/backups`

async function readJson(response: Response) {
  const body = await response.json().catch(() => null)
  if (!response.ok) {
    throw new Error(
      body?.message ?? body?.error?.message ?? `The server answered with ${response.status}`
    )
  }
  return body
}

const send = async (url: string, method: string, body?: unknown) =>
  readJson(
    await fetchHandler(url, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  )

/** Backups made by Socket itself. `useBackupsQuery` has only the Supabase fields. */
export const useSelfHostedBackupsQuery = (projectRef?: string) =>
  useQuery<BackupStatus, Error>({
    queryKey: [...databaseKeys.backups(projectRef), 'self-hosted'],
    queryFn: async ({ signal }) => {
      const body = await readJson(await fetchHandler(getBackupsUrl(projectRef!), { signal }))
      return body.socket
    },
    enabled: !!projectRef,
    refetchInterval: (query) => {
      const data = query.state.data
      const busy =
        data?.running ||
        data?.newProject?.state === 'creating' ||
        data?.newProject?.state === 'restoring'
      // A restore restarts the database under Studio. Keep asking until it answers again.
      return busy || query.state.error ? RUNNING_REFETCH_INTERVAL : IDLE_REFETCH_INTERVAL
    },
    retry: false,
  })

function useBackupAction<TVariables = void, TResult = unknown>(
  projectRef: string | undefined,
  action: (url: string, variables: TVariables) => Promise<TResult>
) {
  const queryClient = useQueryClient()
  return useMutation<TResult, Error, TVariables>({
    mutationFn: (variables) => action(getBackupsUrl(projectRef!), variables),
    onSettled: () => queryClient.invalidateQueries({ queryKey: databaseKeys.backups(projectRef) }),
  })
}

export const useCreateBackupMutation = (projectRef?: string) =>
  useBackupAction(projectRef, (url) => send(url, 'POST'))

export const useDeleteBackupMutation = (projectRef?: string) =>
  useBackupAction<{ name: string }>(projectRef, (url, { name }) => send(`${url}/${name}`, 'DELETE'))

/** A backup by its name, or the state of a chosen moment (an ISO time). */
export type RestoreSource = { name: string } | { moment: string }

export const useRestoreBackupMutation = (projectRef?: string) =>
  useBackupAction<RestoreSource>(projectRef, (url, source) =>
    send(`${url}/restore`, 'POST', { ...source, target: 'in-place', confirm: projectRef })
  )

export const useRestoreToNewProjectMutation = (projectRef?: string) =>
  useBackupAction<RestoreSource & { projectName: string; organizationSlug?: string }>(
    projectRef,
    (url, variables) => send(`${url}/restore`, 'POST', { ...variables, target: 'new-project' })
  )

export const useEnablePitrMutation = (projectRef?: string) =>
  useBackupAction(projectRef, (url) => send(`${url}/pitr`, 'PUT'))

export const useDisablePitrMutation = (projectRef?: string) =>
  useBackupAction(projectRef, (url) => send(`${url}/pitr`, 'DELETE', { confirm: projectRef }))

export const useUndoRestoreMutation = (projectRef?: string) =>
  useBackupAction(projectRef, (url) => send(`${url}/restore`, 'PUT'))

export const useDropSafetyCopyMutation = (projectRef?: string) =>
  useBackupAction(projectRef, (url) => send(`${url}/restore`, 'DELETE', { confirm: projectRef }))

export const useSaveOffsiteMutation = (projectRef?: string) =>
  useBackupAction<OffsiteInput, OffsiteStatus & { newKey: string | null }>(
    projectRef,
    (url, input) => send(`${url}/offsite`, 'PUT', input)
  )

export const useDisableOffsiteMutation = (projectRef?: string) =>
  useBackupAction(projectRef, (url) => send(`${url}/offsite`, 'DELETE'))

export const useRefreshOffsiteMutation = (projectRef?: string) =>
  useBackupAction(projectRef, (url) => send(`${url}/offsite`, 'POST'))

/** The backup key. Asked for only when a person presses the button that shows it. */
export const fetchBackupKey = async (projectRef: string): Promise<string | null> =>
  (await send(`${getBackupsUrl(projectRef)}/offsite?reveal=key`, 'GET')).backupKey ?? null

export type OtherServerKeys = {
  jwtSecret: string | null
  anonKey: string | null
  serviceKey: string | null
}
export const fetchOtherServerKeys = async (projectRef: string): Promise<OtherServerKeys | null> =>
  (await send(`${getBackupsUrl(projectRef)}/restore`, 'GET')).keys ?? null
