import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import {
  cleanPath,
  cleanVersionId,
  deleteVersion,
  listVersions,
  restoreVersion,
  StorageVersionsError,
  versionDownloadUrl,
} from '@/lib/api/self-hosted/storage-versions'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

// The versions of one file: list them, make one current again, or remove one for good.
async function handler(req: NextApiRequest, res: NextApiResponse) {
  const bucket = req.query.id as string
  try {
    switch (req.method) {
      case 'GET': {
        const path = cleanPath(req.query.path)
        // With a version id: a short-lived link to download that version
        if (req.query.versionId !== undefined) {
          const url = await versionDownloadUrl(bucket, path, cleanVersionId(req.query.versionId))
          return res.status(200).json({ url })
        }
        return res.status(200).json({ versions: await listVersions(bucket, path) })
      }
      case 'POST': {
        const path = cleanPath(req.body?.path)
        await restoreVersion(bucket, path, cleanVersionId(req.body?.versionId))
        return res.status(200).json({ versions: await listVersions(bucket, path) })
      }
      case 'DELETE': {
        const path = cleanPath(req.body?.path)
        await deleteVersion(bucket, path, cleanVersionId(req.body?.versionId))
        return res.status(200).json({ versions: await listVersions(bucket, path) })
      }
      default:
        res.setHeader('Allow', ['GET', 'POST', 'DELETE'])
        return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
    }
  } catch (error) {
    if (error instanceof StorageVersionsError) {
      return res.status(error.status).json({ error: { message: error.message, code: error.code } })
    }
    throw error
  }
}
