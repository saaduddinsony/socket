import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { projectKeys } from './keys'
import { fetchHandler } from '@/data/fetchers'
import type { ProjectServices } from '@/lib/api/self-hosted/metadata'
import { BASE_PATH } from '@/lib/constants'

const WORKING_REFETCH_INTERVAL = 2000
const IDLE_REFETCH_INTERVAL = 60_000

const servicesUrl = (projectRef: string) => `${BASE_PATH}/api/platform/projects/${projectRef}/services`

const servicesKey = (projectRef?: string) => [...projectKeys.detail(projectRef), 'services']

async function readJson(response: Response) {
  const body = await response.json().catch(() => null)
  if (!response.ok) {
    throw new Error(body?.message ?? body?.error?.message ?? `The server answered ${response.status}`)
  }
  return body
}

/** A service that is switched on and not up yet, or a change still being made. */
export const isServicesWorking = (data?: ProjectServices) =>
  !!data &&
  (data.job?.state === 'running' ||
    data.updateJob?.state === 'running' ||
    data.services.some((service) => service.enabled && service.state === 'starting'))

/** Self-hosted: the optional services of a project (Realtime, image resizing, AI). */
export const useProjectServicesQuery = (projectRef?: string, { enabled = true } = {}) =>
  useQuery<ProjectServices, Error>({
    queryKey: servicesKey(projectRef),
    queryFn: async ({ signal }) =>
      readJson(await fetchHandler(servicesUrl(projectRef!), { signal })),
    enabled: enabled && !!projectRef,
    refetchInterval: (query) =>
      isServicesWorking(query.state.data) ? WORKING_REFETCH_INTERVAL : IDLE_REFETCH_INTERVAL,
  })

export const useProjectServicesMutation = (projectRef?: string) => {
  const queryClient = useQueryClient()
  return useMutation<ProjectServices, Error, Record<string, boolean>>({
    mutationFn: async (services) =>
      readJson(
        await fetchHandler(servicesUrl(projectRef!), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ services }),
        })
      ),
    onSuccess: (data) => queryClient.setQueryData(servicesKey(projectRef), data),
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: servicesKey(projectRef) }),
        // The project's details carry the switches too: the pages of a service follow them
        queryClient.invalidateQueries({ queryKey: projectKeys.detail(projectRef) }),
      ]),
  })
}

/** Moves the project's own containers to the versions of the installed release. */
export const useProjectStackUpdateMutation = (projectRef?: string) => {
  const queryClient = useQueryClient()
  return useMutation<ProjectServices, Error, void>({
    mutationFn: async () =>
      readJson(
        await fetchHandler(servicesUrl(projectRef!), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'update' }),
        })
      ),
    onSuccess: (data) => queryClient.setQueryData(servicesKey(projectRef), data),
    onSettled: () => queryClient.invalidateQueries({ queryKey: servicesKey(projectRef) }),
  })
}
