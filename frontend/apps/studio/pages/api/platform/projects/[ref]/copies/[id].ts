import { NextApiRequest, NextApiResponse } from 'next'

import { failed } from './index'
import apiWrapper from '@/lib/api/apiWrapper'
import { remakeCopy, removeCopy } from '@/lib/api/self-hosted/copies'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

/** DELETE: remove a read copy and its data. POST: throw its data away and copy it again. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader('Cache-Control', 'no-store')
  const ref = String(req.query.ref)
  const id = String(req.query.id)
  try {
    if (req.method === 'DELETE') {
      await removeCopy(ref, id)
      return res.status(200).json({ id, removed: true })
    }
    if (req.method === 'POST') {
      await remakeCopy(ref, id)
      return res.status(200).json({ id })
    }
    res.setHeader('Allow', ['DELETE', 'POST'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  } catch (error) {
    return failed(res, error)
  }
}
