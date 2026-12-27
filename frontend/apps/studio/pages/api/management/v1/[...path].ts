import type { NextApiRequest, NextApiResponse } from 'next'

import { cliProfile, handleManagementRequest } from '@/lib/api/self-hosted/management/api'
import { BodyError, readManagementBody } from '@/lib/api/self-hosted/management/body'
import { IS_PLATFORM } from '@/lib/constants'

// Next.js turns every upload into text, which damages files. See readManagementBody.
export const config = { api: { bodyParser: false } }

/**
 * The management API for the Supabase CLI, reached as /v1/... (see next.config.js).
 *
 * This route is open to the internet without the dashboard login, so every request must
 * show an access token, checked in handleManagementRequest. The one exception is the CLI
 * profile, which only says where this server is.
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (IS_PLATFORM) return res.status(404).json({ message: 'Not found' })

  const path = req.query.path
  const segments = (Array.isArray(path) ? path : path ? [path] : []).filter(Boolean)

  if (req.method === 'GET' && segments.join('/') === 'cli/profile.yaml') {
    res.setHeader('Content-Type', 'text/yaml; charset=utf-8')
    res.setHeader('Content-Disposition', 'attachment; filename="socket.yaml"')
    return res
      .status(200)
      .send(cliProfile(process.env.SUPABASE_PUBLIC_URL || 'http://localhost:8000'))
  }

  try {
    req.body = await readManagementBody(req)
  } catch (error) {
    if (!(error instanceof BodyError)) throw error
    return res.status(error.status).json({ message: error.message })
  }
  return handleManagementRequest(req, res, segments)
}
