import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { BranchError } from '@/lib/api/self-hosted/branching/branches'
import {
  DEFAULT_MIGRATIONS_PATH,
  getPullRequestSettings,
  listPullRequestBranches,
  removePullRequestSettings,
  savePullRequestSettings,
} from '@/lib/api/self-hosted/branching/pull-requests'

// The GitHub repository whose pull requests get a branch each.
//   GET    the settings (never the token) and the branches made for pull requests
//   PUT    connect or change: { repo, token?, migrations_path?, enabled?, report_status? }
//   DELETE forget the repository and the token; branches that exist stay

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  const ref = req.query.ref as string
  try {
    if (req.method === 'GET') {
      const [settings, branches] = await Promise.all([
        getPullRequestSettings(ref),
        listPullRequestBranches(ref),
      ])
      return res
        .status(200)
        .json({ settings, branches, default_migrations_path: DEFAULT_MIGRATIONS_PATH })
    }
    if (req.method === 'PUT') {
      return res.status(200).json({ settings: await savePullRequestSettings(ref, req.body ?? {}) })
    }
    if (req.method === 'DELETE') {
      await removePullRequestSettings(ref)
      return res.status(200).json({ settings: null })
    }
    res.setHeader('Allow', ['GET', 'PUT', 'DELETE'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  } catch (error: any) {
    const status = error instanceof BranchError ? error.status : 500
    const message = error?.message || 'The GitHub settings could not be read'
    return res.status(status).json({ message, error: { message } })
  }
}
