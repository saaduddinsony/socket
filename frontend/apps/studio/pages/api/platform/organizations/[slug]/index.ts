import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import {
  DefaultProjectOrganizationError,
  deleteSocketOrganization,
  getSocketOrganizationBySlug,
  InvalidOrganizationSlugError,
  OrganizationSlugTakenError,
  updateSocketOrganization,
} from '@/lib/api/self-hosted/metadata'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  const { method } = req

  switch (method) {
    case 'GET':
      return handleGet(req, res)
    case 'PATCH':
      return handlePatch(req, res)
    case 'DELETE':
      return handleDelete(req, res)
    default:
      res.setHeader('Allow', ['GET', 'PATCH', 'DELETE'])
      res.status(405).json({
        data: null,
        error: { message: `Method ${method} Not Allowed` },
      })
  }
}

const handleGet = async (req: NextApiRequest, res: NextApiResponse) => {
  try {
    const org = await getSocketOrganizationBySlug(req.query.slug as string)
    if (!org) return res.status(404).json({ error: { message: 'Organization not found' } })
    return res.status(200).json(org)
  } catch (error: any) {
    return res.status(500).json({
      error: { message: error.message || 'Failed to get organization' },
    })
  }
}

const handlePatch = async (req: NextApiRequest, res: NextApiResponse) => {
  const { name, billing_email, slug } = req.body || {}

  if (name !== undefined && (typeof name !== 'string' || !name.trim())) {
    return res.status(400).json({ error: { message: 'Organization name cannot be empty' } })
  }
  if (billing_email !== undefined && (typeof billing_email !== 'string' || !billing_email.trim())) {
    return res.status(400).json({ error: { message: 'Billing email cannot be empty' } })
  }
  if (slug !== undefined && typeof slug !== 'string') {
    return res.status(400).json({ error: { message: 'Organization slug must be text' } })
  }
  if (name === undefined && billing_email === undefined && slug === undefined) {
    return res.status(400).json({ error: { message: 'Nothing to update' } })
  }

  try {
    const org = await updateSocketOrganization(req.query.slug as string, {
      name,
      billing_email,
      slug,
    })
    if (!org) return res.status(404).json({ error: { message: 'Organization not found' } })
    return res.status(200).json(org)
  } catch (error: any) {
    if (error instanceof InvalidOrganizationSlugError) {
      return res.status(400).json({ message: error.message, error: { message: error.message } })
    }
    if (error instanceof OrganizationSlugTakenError) {
      return res.status(409).json({ message: error.message, error: { message: error.message } })
    }
    return res.status(500).json({
      error: { message: error.message || 'Failed to update organization' },
    })
  }
}

const handleDelete = async (req: NextApiRequest, res: NextApiResponse) => {
  try {
    const isDeleted = await deleteSocketOrganization(req.query.slug as string)
    if (!isDeleted) return res.status(404).json({ error: { message: 'Organization not found' } })
    return res.status(200).json({ success: true })
  } catch (error: any) {
    if (error instanceof DefaultProjectOrganizationError) {
      return res.status(409).json({ error: { message: error.message } })
    }
    return res.status(500).json({
      error: { message: error.message || 'Failed to delete organization' },
    })
  }
}
