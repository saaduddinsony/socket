import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { BASE_PATH } from '@/lib/constants'

export type SsoProvider = {
  id: string
  domains: string[]
  entityId: string
  metadataUrl: string | null
  createdAt: string
}

const key = (projectRef?: string) => ['projects', projectRef, 'auth', 'sso-providers'] as const

async function request<T>(projectRef: string, path = '', init?: RequestInit): Promise<T> {
  const response = await fetch(
    `${BASE_PATH}/api/platform/auth/${projectRef}/sso-providers${path}`,
    {
      ...init,
      headers: { 'Content-Type': 'application/json' },
    }
  )
  const body = await response.json().catch(() => null)
  if (!response.ok) throw new Error(body?.message ?? 'The request failed')
  return body as T
}

export const useSsoProvidersQuery = (projectRef: string | undefined, enabled: boolean) =>
  useQuery({
    queryKey: key(projectRef),
    queryFn: () => request<SsoProvider[]>(projectRef!),
    enabled: enabled && !!projectRef,
  })

export const useSsoProviderCreateMutation = (projectRef: string | undefined) => {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: { metadataUrl?: string; metadataXml?: string; domains: string }) =>
      request<SsoProvider>(projectRef!, '', { method: 'POST', body: JSON.stringify(input) }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: key(projectRef) }),
  })
}

export const useSsoProviderDeleteMutation = (projectRef: string | undefined) => {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => request(projectRef!, `/${id}`, { method: 'DELETE' }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: key(projectRef) }),
  })
}
