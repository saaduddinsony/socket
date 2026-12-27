import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { bucketRoute, deleteVectorIndex, param } from '@/lib/api/self-hosted/special-buckets'

const handler = bucketRoute({
  DELETE: (req) => deleteVectorIndex(param(req, 'id'), param(req, 'indexName')),
})

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)
