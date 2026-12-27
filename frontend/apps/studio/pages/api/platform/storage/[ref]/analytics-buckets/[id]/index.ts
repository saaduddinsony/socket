import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { bucketRoute, deleteAnalyticsBucket, param } from '@/lib/api/self-hosted/special-buckets'

const handler = bucketRoute({
  DELETE: (req) => deleteAnalyticsBucket(param(req, 'id')),
})

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)
