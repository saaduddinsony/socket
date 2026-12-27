import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import {
  bucketRoute,
  getBucketTypesUpgrade,
  startBucketTypesUpgrade,
} from '@/lib/api/self-hosted/special-buckets'

const handler = bucketRoute({
  GET: () => getBucketTypesUpgrade(),
  POST: () => startBucketTypesUpgrade(),
})

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)
