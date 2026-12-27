import { listFileVersions, removeVersion } from '@/lib/api/self-hosted/storage-versions'
import { requiredText, versionsRoute } from '@/lib/api/self-hosted/storage-versions-route'

/** The copies of one file: list them, or remove one old copy for good. */
export default versionsRoute({
  GET: (req, _res, bucket) => listFileVersions(bucket, requiredText(req.query.path, 'path')),
  DELETE: async (req, _res, bucket) => {
    await removeVersion(
      bucket,
      requiredText(req.body?.path, 'path'),
      requiredText(req.body?.versionId, 'versionId')
    )
    return { removed: true }
  },
})
