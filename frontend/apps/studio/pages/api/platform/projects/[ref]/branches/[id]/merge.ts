import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import {
  applyMerge,
  BranchError,
  getBranchRow,
  previewMerge,
  type MergeDirection,
} from '@/lib/api/self-hosted/branching/branches'
import type { Resolution } from '@/lib/api/self-hosted/branching/plan'
import { PgToolError } from '@/lib/api/self-hosted/pg-tools'

// GET shows what a merge would do, POST does it.
//   direction "merge": the branch's changes go to its project (production)
//   direction "update": the project's changes since the branch was made go to the branch

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

function readDirection(value: unknown): MergeDirection {
  return value === 'update' ? 'update' : 'merge'
}

function readResolutions(value: unknown): Record<string, Resolution> {
  let input = value
  if (typeof input === 'string' && input) {
    try {
      input = JSON.parse(input)
    } catch {
      throw new BranchError(400, 'resolutions is not valid JSON')
    }
  }
  const result: Record<string, Resolution> = {}
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    for (const [key, choice] of Object.entries(input)) {
      if (choice === 'source' || choice === 'target') result[key] = choice
    }
  }
  return result
}

async function handler(req: NextApiRequest, res: NextApiResponse) {
  const ref = req.query.ref as string
  const id = req.query.id as string

  try {
    const branch = await getBranchRow(id)
    // A branch is only reachable through its own project
    if (!branch || branch.project_ref !== ref) throw new BranchError(404, 'Branch not found')

    if (req.method === 'GET') {
      const preview = await previewMerge(branch.id, {
        direction: readDirection(req.query.direction),
        resolutions: readResolutions(req.query.resolutions),
      })
      return res.status(200).json(preview)
    }

    if (req.method === 'POST') {
      const { direction, hash, confirmed, resolutions } = req.body ?? {}
      if (typeof hash !== 'string' || !hash) {
        throw new BranchError(400, 'Look at the changes first: the request names no plan.')
      }
      const result = await applyMerge(branch.id, {
        direction: readDirection(direction),
        hash,
        confirmed: Array.isArray(confirmed)
          ? confirmed.filter((item) => typeof item === 'string')
          : [],
        resolutions: readResolutions(resolutions),
      })
      return res.status(200).json(result)
    }

    res.setHeader('Allow', ['GET', 'POST'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  } catch (error: any) {
    const status =
      error instanceof BranchError ? error.status : error instanceof PgToolError ? 502 : 500
    const message = error?.message || 'The merge could not be prepared'
    return res.status(status).json({
      message,
      error: { message },
      ...(error instanceof BranchError && error.details ? { details: error.details } : {}),
    })
  }
}
