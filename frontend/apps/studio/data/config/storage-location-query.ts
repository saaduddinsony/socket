import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'

import { configKeys } from './keys'
import { constructHeaders, fetchHandler } from '@/data/fetchers'
import type { LinkKey } from '@/lib/api/self-hosted/storage-config'
import type { S3Place, StorageLocation } from '@/lib/api/self-hosted/storage-place'
import { API_URL } from '@/lib/constants'
import { ResponseError } from '@/types'

type S3Form = S3Place & { secretKey: string; takeOver: boolean }

export type StorageLocationAction =
  | ({ action: 'check' } & S3Form)
  | { action: 'change-key'; accessKey: string; secretKey: string }
  | { action: 'move-to-s3' | 'move-here' | 'stop' | 'forget' | 'remove-local-copy' }

async function request<T>(
  projectRef: string | undefined,
  path: string,
  init: { body?: unknown; method?: string; signal?: AbortSignal } = {}
) {
  const response = await fetchHandler(`${API_URL}/platform/projects/${projectRef}/config/${path}`, {
    method: init.method,
    headers: await constructHeaders({ 'Content-Type': 'application/json' }),
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: init.signal,
  })
  const answer = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new ResponseError(answer?.error?.message ?? 'Something went wrong', response.status)
  }
  return answer as T
}

export const useStorageLocationQuery = (projectRef: string | undefined, { enabled = true } = {}) =>
  useQuery<StorageLocation, ResponseError>({
    queryKey: configKeys.storageLocation(projectRef),
    queryFn: ({ signal }) => request(projectRef, 'storage-location', { signal }),
    enabled: enabled && !!projectRef,
    refetchInterval: ({ state: { data } }) =>
      data?.available && data.job.state === 'running' ? 1000 : false,
  })

export const useStorageLocationMutation = (projectRef: string | undefined) => {
  const queryClient = useQueryClient()
  return useMutation<StorageLocation, ResponseError, StorageLocationAction>({
    mutationFn: (body) => request(projectRef, 'storage-location', { method: 'POST', body }),
    onSuccess: (data) => queryClient.setQueryData(configKeys.storageLocation(projectRef), data),
    onError: (error) => toast.error(error.message),
  })
}

export const useLinkKeyQuery = (projectRef: string | undefined, { enabled = true } = {}) =>
  useQuery<LinkKey, ResponseError>({
    queryKey: configKeys.storageLinkKey(projectRef),
    queryFn: ({ signal }) => request(projectRef, 'storage-link-key', { signal }),
    enabled: enabled && !!projectRef,
  })

export const useChangeLinkKeyMutation = (projectRef: string | undefined) => {
  const queryClient = useQueryClient()
  return useMutation<LinkKey, ResponseError, void>({
    mutationFn: () => request(projectRef, 'storage-link-key', { method: 'POST' }),
    onSuccess: (data) => queryClient.setQueryData(configKeys.storageLinkKey(projectRef), data),
    onError: (error) => toast.error(error.message),
  })
}
