import type { NextApiRequest, NextApiResponse } from 'next'

import { cliProfile, handleManagementRequest } from '@/lib/api/self-hosted/management/api'
import { IS_PLATFORM } from '@/lib/constants'

// The files of a server function come in one request, up to 4 MB of them
export const config = { api: { bodyParser: { sizeLimit: '6mb' } } }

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

  return handleManagementRequest(req, res, segments)
}
