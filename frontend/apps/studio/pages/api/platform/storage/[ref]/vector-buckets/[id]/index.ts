import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import {
  bucketRoute,
  deleteVectorBucket,
  getVectorBucket,
  param,
} from '@/lib/api/self-hosted/special-buckets'

const handler = bucketRoute({
  GET: (req) => getVectorBucket(param(req, 'id')),
  DELETE: (req) => deleteVectorBucket(param(req, 'id')),
})

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)
