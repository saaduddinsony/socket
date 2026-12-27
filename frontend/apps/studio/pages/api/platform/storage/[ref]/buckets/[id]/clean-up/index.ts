import {
  getBucketVersions,
  parseCleanUpRule,
  removeCleanUpRule,
  saveCleanUpRule,
} from '@/lib/api/self-hosted/storage-versions'
import { versionsRoute } from '@/lib/api/self-hosted/storage-versions-route'

/** The rule that removes old versions. A bucket has none until someone saves one. */
export default versionsRoute({
  PUT: async (req, _res, bucket) => {
    await saveCleanUpRule(bucket, parseCleanUpRule(req.body ?? {}))
    return getBucketVersions(bucket)
  },
  DELETE: async (_req, _res, bucket) => {
    await removeCleanUpRule(bucket)
    return getBucketVersions(bucket)
  },
})
