import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import {
  cleanRule,
  lastRun,
  previewRule,
  readRule,
  removeRule,
  saveRule,
  StorageVersionsError,
} from '@/lib/api/self-hosted/storage-versions'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

// The clean-up rule of a bucket. A bucket has none until someone saves one.
//   GET     the rule and its last run
//   POST    what a rule would delete right now; saves and deletes nothing
//   PUT     saves the rule
//   DELETE  removes it
async function handler(req: NextApiRequest, res: NextApiResponse) {
  const bucket = req.query.id as string
  try {
    switch (req.method) {
      case 'GET': {
        const [{ rule, others }, run] = await Promise.all([readRule(bucket), lastRun(bucket)])
        return res.status(200).json({ rule, otherRules: others, run })
      }
      case 'POST':
        return res.status(200).json({ preview: await previewRule(bucket, cleanRule(req.body)) })
      case 'PUT': {
        const rule = cleanRule(req.body)
        await saveRule(bucket, rule, req.body?.replaceOtherRules === true)
        return res.status(200).json({ rule })
      }
      case 'DELETE':
        await removeRule(bucket)
        return res.status(200).json({ rule: null })
      default:
        res.setHeader('Allow', ['GET', 'POST', 'PUT', 'DELETE'])
        return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
    }
  } catch (error) {
    if (error instanceof StorageVersionsError) {
      return res.status(error.status).json({ error: { message: error.message, code: error.code } })
    }
    throw error
  }
}
