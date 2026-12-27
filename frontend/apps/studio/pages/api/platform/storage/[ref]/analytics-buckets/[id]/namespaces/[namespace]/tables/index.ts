import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import {
  bodyText,
  bucketRoute,
  createTable,
  listTables,
  param,
  StorageServiceError,
} from '@/lib/api/self-hosted/special-buckets'

const handler = bucketRoute({
  GET: async (req) => ({
    data: (await listTables(param(req, 'id'), param(req, 'namespace'))).map((name) => ({ name })),
  }),
  POST: async (req) => {
    const name = bodyText(req, 'name')
    const { fields } = req.body
    if (!Array.isArray(fields) || !fields.length) {
      throw new StorageServiceError(400, 'A table needs at least one column')
    }
    await createTable(param(req, 'id'), param(req, 'namespace'), name, fields)
    return { name }
  },
})

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)
