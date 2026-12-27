import { Admonition } from 'ui-patterns/admonition'

import type { ResponseError } from '@/types'

/** What the server answers when a project's Storage does not know this kind of bucket. */
export const isBucketTypeUnavailable = (error?: ResponseError | null) => error?.code === 501

export const BucketTypeUnavailable = () => (
  <Admonition
    type="default"
    title="This project does not have this kind of bucket yet"
    description="Its Storage service was started by an older version of Socket. New projects have it, and so does the default project after an update. Your files are not affected."
  />
)
