import { useQueryClient } from '@tanstack/react-query'
import { useParams } from 'common'
import { useEffect, useRef } from 'react'
import { toast } from 'sonner'
import { Button } from 'ui'
import { Admonition } from 'ui-patterns/admonition'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import {
  useBucketTypesUpgradeMutation,
  useBucketTypesUpgradeQuery,
} from '@/data/storage/bucket-types-upgrade'
import { storageKeys } from '@/data/storage/keys'
import type { ResponseError } from '@/types'

/** What the server answers when a project's Storage does not know this kind of bucket. */
export const isBucketTypeUnavailable = (error?: ResponseError | null) => error?.code === 501

export const BucketTypeUnavailable = () => {
  const { ref } = useParams()
  const queryClient = useQueryClient()
  const { data, error, isPending } = useBucketTypesUpgradeQuery(ref)
  const {
    mutate: start,
    isPending: isStarting,
    error: startError,
  } = useBucketTypesUpgradeMutation(ref)

  const isRunning = isStarting || data?.job?.state === 'running'
  const wasRunning = useRef(false)
  useEffect(() => {
    if (isRunning) {
      wasRunning.current = true
    } else if (wasRunning.current) {
      wasRunning.current = false
      if (data?.job?.state !== 'done') return
      toast.success('Vector buckets and analytics buckets are on')
      for (const queryKey of [storageKeys.vectorBuckets(ref), storageKeys.analyticsBuckets(ref)]) {
        queryClient.invalidateQueries({ queryKey })
      }
    }
  }, [isRunning, data?.job?.state, queryClient, ref])

  if (isPending && !error) return <GenericSkeletonLoader />

  if (!data?.needed) {
    return (
      <Admonition
        type="default"
        title="This kind of bucket is off on this server"
        description={
          error?.message ??
          data?.reason ??
          'Analytics buckets need the file storage that comes with Socket (STORAGE_BACKEND=file). When it is in use, the log of the Storage service says why they are off.'
        }
      />
    )
  }

  const failure = startError?.message ?? (data.job?.state === 'failed' ? data.job.error : undefined)

  return (
    <Admonition
      type={failure && !isRunning ? 'warning' : 'default'}
      title="This project does not have this kind of bucket yet"
      description={
        <>
          <p>
            The project was made by an older version of Socket. Turn on vector buckets and analytics
            buckets here. Files, keys and settings stay as they are, and uploads and downloads pause
            for a few seconds.
          </p>
          {failure && !isRunning && <p>It did not work: {failure}</p>}
          <Button
            type="default"
            className="mt-3"
            loading={isRunning}
            disabled={isRunning}
            onClick={() => start()}
          >
            {isRunning ? (data.job?.step ?? 'Starting') : 'Turn on both'}
          </Button>
        </>
      }
    />
  )
}
