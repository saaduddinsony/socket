import { parseCleanUpRule, previewCleanUp } from '@/lib/api/self-hosted/storage-versions'
import { versionsRoute } from '@/lib/api/self-hosted/storage-versions-route'

/** What a clean-up rule would remove right now. Changes nothing. */
export default versionsRoute({
  GET: (req, _res, bucket) => previewCleanUp(bucket, parseCleanUpRule(req.query)),
})
