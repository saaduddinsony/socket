import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import {
  getSocketProjectServices,
  setSocketProjectServices,
  updateSocketProjectStack,
} from '@/lib/api/self-hosted/metadata'
import { ProvisionerError } from '@/lib/api/self-hosted/project-stack'

// The optional services of a project (Realtime, image resizing, AI): which are switched on,
// what runs, and switching them. Like every route under /api/platform it is reached with
// the dashboard login only.

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

const fail = (res: NextApiResponse, error: any) => {
  const status = error instanceof ProvisionerError ? error.status : 400
  const message = error?.message || 'The services could not be read'
  // Studio shows the top-level message of a failed answer
  return res.status(status).json({ message, error: { message } })
}

async function handler(req: NextApiRequest, res: NextApiResponse) {
  const ref = req.query.ref as string

  if (req.method === 'GET') {
    try {
      return res.status(200).json(await getSocketProjectServices(ref))
    } catch (error) {
      return fail(res, error)
    }
  }

  if (req.method === 'PATCH') {
    const services = req.body?.services
    if (!services || typeof services !== 'object' || Array.isArray(services)) {
      return fail(res, new Error('Send the switches to change, such as {"services": {"ai": true}}'))
    }
    try {
      return res.status(202).json(await setSocketProjectServices(ref, services))
    } catch (error) {
      return fail(res, error)
    }
  }

  // Moves the project's own containers to the versions of the installed release
  if (req.method === 'POST') {
    if (req.body?.action !== 'update') {
      return fail(res, new Error('Send {"action": "update"} to update the services of this project'))
    }
    try {
      return res.status(202).json(await updateSocketProjectStack(ref))
    } catch (error) {
      return fail(res, error)
    }
  }

  res.setHeader('Allow', ['GET', 'PATCH', 'POST'])
  return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
}
