import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import {
  cleanPath,
  cleanVersionId,
  listDeleted,
  StorageVersionsError,
  undoDelete,
} from '@/lib/api/self-hosted/storage-versions'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

// Files that were deleted while the bucket kept versions: list them, or bring one back.
async function handler(req: NextApiRequest, res: NextApiResponse) {
  const bucket = req.query.id as string
  try {
    switch (req.method) {
      case 'GET':
        return res.status(200).json({ files: await listDeleted(bucket) })
      case 'POST': {
        const path = cleanPath(req.body?.path)
        await undoDelete(bucket, path, cleanVersionId(req.body?.markerVersionId))
        return res.status(200).json({ files: await listDeleted(bucket) })
      }
      default:
        res.setHeader('Allow', ['GET', 'POST'])
        return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
    }
  } catch (error) {
    if (error instanceof StorageVersionsError) {
      return res.status(error.status).json({ error: { message: error.message, code: error.code } })
    }
    throw error
  }
}
