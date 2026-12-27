import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { storageKeys } from './keys'
import { fetchGet, fetchPost } from '@/data/fetchers'
import { API_URL } from '@/lib/constants'
import type { BucketTypesUpgrade } from '@/lib/api/self-hosted/special-buckets'
import type { ResponseError } from '@/types'

// Socket's own route: a project made by an older version gets vector and analytics buckets
// when its Storage service is started again the way a new project's is.

const address = (projectRef: string) => `${API_URL}/platform/storage/${projectRef}/bucket-types`

export const useBucketTypesUpgradeQuery = (projectRef?: string) =>
  useQuery<BucketTypesUpgrade, ResponseError>({
    queryKey: storageKeys.bucketTypes(projectRef),
    queryFn: async ({ signal }) => {
      const response = await fetchGet<BucketTypesUpgrade>(address(projectRef!), {
        abortSignal: signal,
      })
      if ('error' in response) throw response.error
      return response as BucketTypesUpgrade
    },
    enabled: typeof projectRef !== 'undefined',
    staleTime: 0,
    refetchInterval: (query) => (query.state.data?.job?.state === 'running' ? 2000 : false),
  })

export const useBucketTypesUpgradeMutation = (projectRef?: string) => {
  const queryClient = useQueryClient()
  return useMutation<unknown, ResponseError>({
    mutationFn: async () => {
      const response = await fetchPost(address(projectRef!), {})
      if (response && 'error' in response) throw response.error
      return response
    },
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: storageKeys.bucketTypes(projectRef) }),
  })
}
