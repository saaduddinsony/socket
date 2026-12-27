import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { getSocketProjects } from '@/lib/api/self-hosted/metadata'
import { hasOwnStack } from '@/lib/api/self-hosted/project-stack'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

/** The projects an access token can be limited to: those with a database of their own. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }

  try {
    const projects = await getSocketProjects()
    return res
      .status(200)
      .json(
        projects
          .filter((project) => project.ref === 'default' || hasOwnStack(project))
          .map((project) => ({ ref: project.ref, name: project.name }))
      )
  } catch (error: any) {
    const message = error.message || 'Failed to list projects'
    return res.status(500).json({ message, error: { message } })
  }
}
