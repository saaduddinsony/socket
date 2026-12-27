import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import {
  bodyText,
  bucketRoute,
  createAnalyticsBucket,
  listAnalyticsBuckets,
} from '@/lib/api/self-hosted/special-buckets'

const handler = bucketRoute({
  GET: () => listAnalyticsBuckets(),
  POST: (req) => createAnalyticsBucket(bodyText(req, 'bucketName')),
})

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)
