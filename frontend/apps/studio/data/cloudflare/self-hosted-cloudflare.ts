import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import type { CloudflareConnection } from '@/lib/api/self-hosted/integrations/cloudflare'
import { BASE_PATH } from '@/lib/constants'

export type { CloudflareConnection }

async function request(
  projectRef: string,
  { method = 'GET', body }: { method?: string; body?: unknown } = {},
  signal?: AbortSignal
): Promise<CloudflareConnection> {
  const response = await fetch(
    `${BASE_PATH}/api/platform/projects/${encodeURIComponent(projectRef)}/integrations/cloudflare`,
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
  return answer as CloudflareConnection
}

/** Whether a project's Cloudflare cache can be cleared from here, and the actions to do it. */
export function useSelfHostedCloudflare(projectRef?: string) {
  const queryClient = useQueryClient()
  const queryKey = ['cloudflare', projectRef] as const

  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => request(projectRef!, {}, signal),
    enabled: !!projectRef,
  })

  const useChange = <T = void>(
    toRequest: (input: T) => { method?: string; body?: unknown }
  ) =>
    useMutation({
      mutationFn: (input: T) => request(projectRef!, toRequest(input)),
      onSuccess: (info) => queryClient.setQueryData(queryKey, info),
    })

  return {
    query,
    connect: useChange<{ zone: string; token: string }>((body) => ({ method: 'POST', body })),
    purge: useChange(() => ({ method: 'POST', body: { action: 'purge' } })),
    remove: useChange(() => ({ method: 'DELETE' })),
  }
}
