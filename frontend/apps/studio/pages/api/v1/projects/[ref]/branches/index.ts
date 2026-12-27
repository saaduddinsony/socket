import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { BranchError, createStackBranch } from '@/lib/api/self-hosted/branching/branches'
import {
  getSocketBranchByIdOrRef,
  getSocketBranches,
  publicIdOfProjectRef,
} from '@/lib/api/self-hosted/metadata'
import { ProvisionerError } from '@/lib/api/self-hosted/project-stack'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  const { method } = req

  switch (method) {
    case 'GET':
      return handleGet(req, res)
    case 'POST':
      return handlePost(req, res)
    default:
      res.setHeader('Allow', ['GET', 'POST'])
      res.status(405).json({
        data: null,
        error: { message: `Method ${method} Not Allowed` },
      })
  }
}

const handleGet = async (req: NextApiRequest, res: NextApiResponse) => {
  const ref = req.query.ref as string
  try {
    const branches = await getSocketBranches(ref)
    // The dashboard knows the project by the ID in its address, which people can change
    const publicId = await publicIdOfProjectRef(ref)
    const shown = (id: unknown) => (id === ref ? publicId : id)
    return res.status(200).json(
      publicId === ref
        ? branches
        : branches.map((branch: Record<string, unknown>) => ({
            ...branch,
            project_ref: shown(branch.project_ref),
            parent_project_ref: shown(branch.parent_project_ref),
          }))
    )
  } catch (error: any) {
    return res.status(500).json({ error: { message: error.message || 'Failed to list branches' } })
  }
}

const handlePost = async (req: NextApiRequest, res: NextApiResponse) => {
  const ref = req.query.ref as string
  const { branch_name, branchName, git_branch, gitBranch, with_data, withData } = req.body || {}

  const name = branch_name || branchName
  if (!name || typeof name !== 'string') {
    return res.status(400).json({ error: { message: 'Branch name is required' } })
  }

  try {
    // A branch starts without the project's rows, users and files unless that is asked for
    const row = await createStackBranch({
      projectRef: ref,
      branchName: name,
      gitBranch: git_branch || gitBranch,
      withData: (with_data ?? withData) === true,
    })
    return res.status(201).json(await getSocketBranchByIdOrRef(row.id))
  } catch (error: any) {
    const status =
      error instanceof BranchError || error instanceof ProvisionerError ? error.status : 500
    const message = error.message || 'Failed to create branch'
    // The dashboard shows `message`; `error` is what the other routes answer with
    return res.status(status).json({ message, error: { message } })
  }
}
