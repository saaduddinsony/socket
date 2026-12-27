import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { BranchError } from '@/lib/api/self-hosted/branching/branches'
import { approvePullRequest } from '@/lib/api/self-hosted/branching/pull-requests'

// A person's yes for one commit of a pull request that comes from a fork: { number, sha }.
// Its SQL runs on a branch at the next check. A newer commit needs a new yes.

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }
  try {
    const { number, sha } = req.body ?? {}
    await approvePullRequest(req.query.ref as string, number, sha)
    return res.status(200).json({ approved: true })
  } catch (error: any) {
    const status = error instanceof BranchError ? error.status : 500
    const message = error?.message || 'The pull request could not be approved'
    return res.status(status).json({ message, error: { message } })
  }
}
