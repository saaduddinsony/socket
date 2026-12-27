import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import {
  bodyText,
  bucketRoute,
  createVectorBucket,
  listVectorBuckets,
} from '@/lib/api/self-hosted/special-buckets'

const handler = bucketRoute({
  GET: () => listVectorBuckets(),
  POST: (req) => createVectorBucket(bodyText(req, 'bucketName')),
})

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)
