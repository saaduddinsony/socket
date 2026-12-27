import { listDeletedFiles } from '@/lib/api/self-hosted/storage-versions'
import { versionsRoute } from '@/lib/api/self-hosted/storage-versions-route'

const text = (value: unknown) => (typeof value === 'string' ? value : '')

/** Files that were deleted while the bucket kept old versions. */
export default versionsRoute({
  GET: (req, _res, bucket) =>
    listDeletedFiles(bucket, {
      search: text(req.query.search),
      after: text(req.query.after),
    }),
})
