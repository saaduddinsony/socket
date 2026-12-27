import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import {
  createSocketOrganization,
  getSocketOrganizations,
  InvalidOrganizationSlugError,
  OrganizationSlugTakenError,
} from '@/lib/api/self-hosted/metadata'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  const { method } = req

  switch (method) {
    case 'GET':
      return handleGetAll(req, res)
    case 'POST':
      return handleCreate(req, res)
    default:
      res.setHeader('Allow', ['GET', 'POST'])
      res.status(405).json({ data: null, error: { message: `Method ${method} Not Allowed` } })
  }
}

const handleGetAll = async (req: NextApiRequest, res: NextApiResponse) => {
  try {
    const orgs = await getSocketOrganizations()
    return res.status(200).json(orgs)
  } catch (error: any) {
    return res
      .status(500)
      .json({ error: { message: error.message || 'Failed to list organizations' } })
  }
}

const handleCreate = async (req: NextApiRequest, res: NextApiResponse) => {
  const { name, slug } = req.body || {}
  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: { message: 'Organization name is required' } })
  }
  if (slug !== undefined && typeof slug !== 'string') {
    return res.status(400).json({ error: { message: 'Organization slug must be text' } })
  }

  try {
    const org = await createSocketOrganization({ name: name.trim(), slug })
    return res.status(201).json(org)
  } catch (error: any) {
    // `message` at the top is what the dashboard's fetcher shows
    if (error instanceof InvalidOrganizationSlugError) {
      return res.status(400).json({ message: error.message, error: { message: error.message } })
    }
    if (error instanceof OrganizationSlugTakenError) {
      return res.status(409).json({ message: error.message, error: { message: error.message } })
    }
    return res
      .status(500)
      .json({ error: { message: error.message || 'Failed to create organization' } })
  }
}
