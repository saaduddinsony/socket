import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { bucketRoute, deleteNamespace, param } from '@/lib/api/self-hosted/special-buckets'

const handler = bucketRoute({
  DELETE: (req) => deleteNamespace(param(req, 'id'), param(req, 'namespace')),
})

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)
