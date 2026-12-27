import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { BranchError } from '@/lib/api/self-hosted/branching/branches'
import { GitHubError, syncPullRequests } from '@/lib/api/self-hosted/branching/pull-requests'

// Looks at the repository's open pull requests now, without waiting for the next minute

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }
  try {
    return res.status(200).json(await syncPullRequests(req.query.ref as string))
  } catch (error: any) {
    const status =
      error instanceof BranchError ? error.status : error instanceof GitHubError ? 502 : 500
    const message = error?.message || 'The pull requests could not be checked'
    return res.status(status).json({ message, error: { message } })
  }
}
