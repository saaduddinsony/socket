import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'

import { configKeys } from './keys'
import { constructHeaders, fetchHandler } from '@/data/fetchers'
import type { SigningAction, SigningView } from '@/lib/api/self-hosted/signing'
import { API_URL } from '@/lib/constants'
import { ResponseError } from '@/types'

export type { SigningAction, SigningView }
export type NewestKeys = { anonKey: string; serviceKey: string; secret: string }

async function request<T>(
  projectRef: string | undefined,
  { path = '', ...init }: { path?: string; body?: unknown; signal?: AbortSignal } = {}
) {
  const response = await fetchHandler(
    `${API_URL}/platform/projects/${projectRef}/signing-keys${path}`,
    {
      method: init.body === undefined ? 'GET' : 'POST',
      headers: await constructHeaders({ 'Content-Type': 'application/json' }),
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: init.signal,
    }
  )
  const answer = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new ResponseError(answer?.error?.message ?? 'Something went wrong', response.status)
  }
  return answer as T
}

export const useSigningKeysQuery = (projectRef: string | undefined, { enabled = true } = {}) =>
  useQuery<SigningView, ResponseError>({
    queryKey: configKeys.signingKeys(projectRef),
    queryFn: ({ signal }) => request(projectRef, { signal }),
    enabled: enabled && !!projectRef,
    refetchInterval: ({ state: { data } }) =>
      data?.busy ? 1000 : data?.step === 'switched' ? 30_000 : false,
  })

/** Read when someone asks to see them, and not kept afterwards. */
export const useNewestKeysQuery = (projectRef: string | undefined, { enabled = true } = {}) =>
  useQuery<NewestKeys, ResponseError>({
    queryKey: configKeys.newestKeys(projectRef),
    queryFn: ({ signal }) => request(projectRef, { path: '/newest', signal }),
    enabled: enabled && !!projectRef,
    staleTime: 0,
    gcTime: 0,
  })

export const useSigningStepMutation = (projectRef: string | undefined) => {
  const queryClient = useQueryClient()
  return useMutation<SigningView, ResponseError, SigningAction>({
    mutationFn: (action) => request(projectRef, { body: { action } }),
    onSuccess: (data) => queryClient.setQueryData(configKeys.signingKeys(projectRef), data),
    onError: (error) => toast.error(error.message),
  })
}
