import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import {
  bucketStatus,
  historyUsage,
  setBucketStatus,
  StorageVersionsError,
  versioningAvailable,
} from '@/lib/api/self-hosted/storage-versions'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

// Whether a bucket keeps old versions of its files, and how much they take.
async function handler(req: NextApiRequest, res: NextApiResponse) {
  const bucket = req.query.id as string
  try {
    switch (req.method) {
      case 'GET': {
        const available = await versioningAvailable(bucket)
        if (!available) return res.status(200).json({ available: false })
        const [status, usage] = await Promise.all([bucketStatus(bucket), historyUsage(bucket)])
        return res.status(200).json({ available: true, status, usage })
      }
      case 'PUT': {
        const status = await setBucketStatus(bucket, req.body?.status)
        return res.status(200).json({ status })
      }
      default:
        res.setHeader('Allow', ['GET', 'PUT'])
        return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
    }
  } catch (error) {
    if (error instanceof StorageVersionsError) {
      return res.status(error.status).json({ error: { message: error.message, code: error.code } })
    }
    throw error
  }
}
