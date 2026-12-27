import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { bucketRoute, deleteTable, getTable, param } from '@/lib/api/self-hosted/special-buckets'

const at = (req: NextApiRequest) =>
  [param(req, 'id'), param(req, 'namespace'), param(req, 'table')] as const

const handler = bucketRoute({
  GET: (req) => getTable(...at(req)),
  // Without purge the table disappears from the bucket and its files stay on the server
  DELETE: (req) => deleteTable(...at(req), req.query.purge === 'true'),
})

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)
