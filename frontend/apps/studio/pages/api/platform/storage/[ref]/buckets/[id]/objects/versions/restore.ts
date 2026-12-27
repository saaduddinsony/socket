import { restoreVersion } from '@/lib/api/self-hosted/storage-versions'
import { requiredText, versionsRoute } from '@/lib/api/self-hosted/storage-versions-route'

/** Makes an old copy the current one again. The current copy becomes an old version. */
export default versionsRoute({
  POST: async (req, _res, bucket) => {
    await restoreVersion(
      bucket,
      requiredText(req.body?.path, 'path'),
      requiredText(req.body?.versionId, 'versionId')
    )
    return { restored: true }
  },
})
