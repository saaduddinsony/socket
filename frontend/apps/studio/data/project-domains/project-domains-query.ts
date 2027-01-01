import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import type { CustomDomain, EdgeInfo } from '@/lib/api/self-hosted/custom-domains'
import { BASE_PATH, IS_PLATFORM } from '@/lib/constants'

export type { CustomDomain, EdgeInfo }
export type ProjectDomains = { domains: CustomDomain[]; edge: EdgeInfo; serverHost: string | null }

export const projectDomainKeys = {
  list: (ref: string | undefined) => ['self-hosted', 'project-domains', ref] as const,
}

const endpoint = (ref: string, id?: string) =>
  `${BASE_PATH}/api/platform/projects/${ref}/domains${id ? `/${id}` : ''}`

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init)
  const body = await response.json().catch(() => null)
  if (!response.ok || !body) {
    throw new Error(body?.message ?? `The server answered ${response.status}`)
  }
  return body as T
}

const json = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
})

export function useProjectDomainsQuery(ref: string | undefined) {
  return useQuery({
    queryKey: projectDomainKeys.list(ref),
    queryFn: () => request<ProjectDomains>(endpoint(ref!)),
    enabled: !IS_PLATFORM && !!ref,
  })
}

export function useAddProjectDomainMutation(ref: string | undefined) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (domain: string) => request<CustomDomain>(endpoint(ref!), json('POST', { domain })),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: projectDomainKeys.list(ref) }),
  })
}

/** Looks at the domain again. `force` serves it although its DNS does not show this server. */
export function useCheckProjectDomainMutation(ref: string | undefined) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, force }: { id: string; force?: boolean }) =>
      request<CustomDomain>(endpoint(ref!, id), json('POST', { force })),
    onSuccess: (domain) => {
      queryClient.setQueryData<ProjectDomains>(projectDomainKeys.list(ref), (current) =>
        current
          ? {
              ...current,
              domains: current.domains.map((item) => (item.id === domain.id ? domain : item)),
            }
          : current
      )
      return queryClient.invalidateQueries({ queryKey: projectDomainKeys.list(ref) })
    },
  })
}

export function useRemoveProjectDomainMutation(ref: string | undefined) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => request<{ removed: boolean }>(endpoint(ref!, id), json('DELETE')),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: projectDomainKeys.list(ref) }),
  })
}
