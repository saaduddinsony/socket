import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { toast } from 'sonner'

import { storageKeys } from './keys'
import { constructHeaders, fetchHandler } from '@/data/fetchers'
import type {
  BucketVersions,
  CleanUpPreview,
  CleanUpRule,
  DeletedFile,
  FileVersion,
} from '@/lib/api/self-hosted/storage-versions'
import { API_URL } from '@/lib/constants'
import { ResponseError } from '@/types'

export type BucketVariables = {
  projectRef: string | undefined
  bucketId: string | undefined
}
type VersionVariables = { path: string; versionId: string }

const bucketUrl = ({ projectRef, bucketId }: BucketVariables, path: string) =>
  `${API_URL}/platform/storage/${projectRef}/buckets/${encodeURIComponent(bucketId ?? '')}/${path}`

async function request<T>(
  url: string,
  init: { method?: string; body?: unknown; signal?: AbortSignal } = {}
) {
  const response = await fetchHandler(url, {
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

/** The address of one copy of a file, as a download */
export const versionDownloadUrl = (
  bucket: BucketVariables,
  { path, versionId }: VersionVariables
) => bucketUrl(bucket, `objects/versions/download?${new URLSearchParams({ path, versionId })}`)

export const useBucketVersionsQuery = (bucket: BucketVariables, { enabled = true } = {}) =>
  useQuery<BucketVersions, ResponseError>({
    queryKey: storageKeys.bucketVersions(bucket.projectRef, bucket.bucketId),
    queryFn: ({ signal }) => request(bucketUrl(bucket, 'versions'), { signal }),
    enabled: enabled && !!bucket.projectRef && !!bucket.bucketId,
  })

export const useCleanUpPreviewQuery = (bucket: BucketVariables, rule: CleanUpRule | null) =>
  useQuery<CleanUpPreview, ResponseError>({
    queryKey: [...storageKeys.bucketVersions(bucket.projectRef, bucket.bucketId), 'preview', rule],
    queryFn: ({ signal }) =>
      request(bucketUrl(bucket, `clean-up/preview?days=${rule!.days}&keep=${rule!.keep}`), {
        signal,
      }),
    enabled: rule !== null && !!bucket.projectRef && !!bucket.bucketId,
    // What a rule removes changes with every upload: never decide on an old answer
    staleTime: 0,
  })

export const useFileVersionsQuery = (
  bucket: BucketVariables,
  path: string | undefined,
  { enabled = true } = {}
) =>
  useQuery<{ versions: FileVersion[]; more: boolean }, ResponseError>({
    queryKey: [...storageKeys.bucketVersions(bucket.projectRef, bucket.bucketId), 'file', path],
    queryFn: ({ signal }) =>
      request(bucketUrl(bucket, `objects/versions?${new URLSearchParams({ path: path! })}`), {
        signal,
      }),
    enabled: enabled && !!path && !!bucket.projectRef && !!bucket.bucketId,
  })

export const useDeletedFilesQuery = (
  bucket: BucketVariables,
  search: string,
  { enabled = true } = {}
) =>
  useInfiniteQuery({
    queryKey: [
      ...storageKeys.bucketVersions(bucket.projectRef, bucket.bucketId),
      'deleted',
      search,
    ] as const,
    queryFn: ({ signal, pageParam }) =>
      request<{ files: DeletedFile[]; next: string | null }>(
        bucketUrl(bucket, `objects/deleted?${new URLSearchParams({ search, after: pageParam })}`),
        { signal }
      ),
    initialPageParam: '',
    getNextPageParam: (page) => page.next ?? undefined,
    placeholderData: keepPreviousData,
    enabled: enabled && !!bucket.projectRef && !!bucket.bucketId,
  })

/** A change to a bucket's versions. Everything shown about them is read again afterwards. */
function useVersionsMutation<TVariables>(
  bucket: BucketVariables,
  call: (variables: TVariables) => Promise<unknown>
) {
  const queryClient = useQueryClient()
  return useMutation<unknown, ResponseError, TVariables>({
    mutationFn: call,
    onSuccess: () =>
      queryClient.invalidateQueries({
        queryKey: storageKeys.bucketVersions(bucket.projectRef, bucket.bucketId),
      }),
    onError: (error) => {
      toast.error(error.message)
    },
  })
}

export const useSetVersioningMutation = (bucket: BucketVariables) =>
  useVersionsMutation<{ on: boolean }>(bucket, (body) =>
    request(bucketUrl(bucket, 'versions'), { method: 'PATCH', body })
  )

export const useSaveCleanUpMutation = (bucket: BucketVariables) =>
  useVersionsMutation<CleanUpRule>(bucket, (body) =>
    request(bucketUrl(bucket, 'clean-up'), { method: 'PUT', body })
  )

export const useRemoveCleanUpMutation = (bucket: BucketVariables) =>
  useVersionsMutation<void>(bucket, () =>
    request(bucketUrl(bucket, 'clean-up'), { method: 'DELETE' })
  )

export const useRestoreVersionMutation = (bucket: BucketVariables) =>
  useVersionsMutation<VersionVariables>(bucket, (body) =>
    request(bucketUrl(bucket, 'objects/versions/restore'), {
      method: 'POST',
      body,
    })
  )

export const useRemoveVersionMutation = (bucket: BucketVariables) =>
  useVersionsMutation<VersionVariables>(bucket, (body) =>
    request(bucketUrl(bucket, 'objects/versions'), { method: 'DELETE', body })
  )
