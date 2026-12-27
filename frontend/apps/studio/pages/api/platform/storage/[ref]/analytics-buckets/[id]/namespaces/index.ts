import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import {
  bodyText,
  bucketRoute,
  createNamespace,
  listNamespaces,
  param,
} from '@/lib/api/self-hosted/special-buckets'

const handler = bucketRoute({
  GET: async (req) => ({
    data: (await listNamespaces(param(req, 'id'))).map((namespace) => ({ namespace })),
  }),
  POST: (req) => createNamespace(param(req, 'id'), bodyText(req, 'namespace')),
})

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)
