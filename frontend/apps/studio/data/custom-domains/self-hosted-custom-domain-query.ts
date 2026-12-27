import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { customDomainKeys } from './keys'
import type { CustomDomain, CustomDomainInfo } from '@/lib/api/self-hosted/custom-domains'
import { BASE_PATH } from '@/lib/constants'

export type { CustomDomain, CustomDomainInfo }

async function request(
  projectRef: string,
  { method = 'GET', path = '', body }: { method?: string; path?: string; body?: unknown } = {},
  signal?: AbortSignal
): Promise<CustomDomainInfo> {
  const response = await fetch(
    `${BASE_PATH}/api/platform/projects/${encodeURIComponent(projectRef)}/custom-domain${path}`,
    {
      method,
      signal,
      ...(body !== undefined && {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    }
  )
  const answer = await response.json().catch(() => null)
  if (!response.ok || !answer) {
    throw new Error(answer?.message ?? `The server answered ${response.status}`)
  }
  return answer as CustomDomainInfo
}

export const getSelfHostedCustomDomain = (projectRef: string, signal?: AbortSignal) =>
  request(projectRef, {}, signal)

/** The domain of a self-hosted project, and what it takes to change it. */
export function useSelfHostedCustomDomain(projectRef?: string) {
  const queryClient = useQueryClient()
  const queryKey = customDomainKeys.selfHosted(projectRef)

  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => getSelfHostedCustomDomain(projectRef!, signal),
    enabled: !!projectRef,
    // The server looks at the domain once a minute until it works
    refetchInterval: ({ state }) =>
      state.data?.domain && !['ready', 'active'].includes(state.data.domain.state) ? 5000 : false,
  })

  const useChange = <T = void>(
    toRequest: (input: T) => { method: string; path?: string; body?: unknown }
  ) =>
    useMutation({
      mutationFn: (input: T) => request(projectRef!, toRequest(input)),
      onSuccess: (info) => {
        queryClient.setQueryData(queryKey, info)
        // What other pages show as the address of the project
        return queryClient.invalidateQueries({ queryKey: customDomainKeys.list(projectRef) })
      },
    })

  return {
    query,
    add: useChange<{ hostname: string }>((body) => ({ method: 'POST', body })),
    check: useChange<{ proxied?: boolean }>((body) => ({ method: 'POST', path: '/check', body })),
    activate: useChange(() => ({ method: 'POST', path: '/activate' })),
    remove: useChange(() => ({ method: 'DELETE' })),
  }
}
