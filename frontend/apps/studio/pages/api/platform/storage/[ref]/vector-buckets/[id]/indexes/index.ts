import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import {
  bodyText,
  bucketRoute,
  createVectorIndex,
  listVectorIndexes,
  param,
} from '@/lib/api/self-hosted/special-buckets'

const handler = bucketRoute({
  GET: (req) => listVectorIndexes(param(req, 'id')),
  POST: async (req) => {
    const name = bodyText(req, 'indexName')
    await createVectorIndex(param(req, 'id'), {
      indexName: name,
      dimension: req.body.dimension,
      distanceMetric: req.body.distanceMetric,
      metadataKeys: req.body.metadataKeys,
    })
    return { name }
  },
})

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)
