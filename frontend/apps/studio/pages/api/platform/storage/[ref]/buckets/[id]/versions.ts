import { getBucketVersions, setVersioning } from '@/lib/api/self-hosted/storage-versions'
import { versionsRoute } from '@/lib/api/self-hosted/storage-versions-route'

/** Whether a bucket keeps old versions of its files, and how many there are. */
export default versionsRoute({
  GET: (_req, _res, bucket) => getBucketVersions(bucket),
  PATCH: async (req, _res, bucket) => {
    await setVersioning(bucket, req.body?.on)
    return getBucketVersions(bucket)
  },
})
