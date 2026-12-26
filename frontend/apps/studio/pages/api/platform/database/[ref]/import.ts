import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { explainImportError } from '@/lib/api/self-hosted/import-error'
import {
  DASHBOARD_SESSION_COOKIE,
  hasValidDashboardCredentials,
  hasValidDashboardSession,
  isDashboardAuthEnabled,
} from '@/lib/api/self-hosted/dashboard-auth'
import { restoreFile } from '@/lib/api/self-hosted/pg-tools'

// The body is the file itself, streamed to disk
export const config = { api: { bodyParser: false } }

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  // proxy.ts does this for all other routes, but it cannot pass on large bodies
  const isSignedIn =
    hasValidDashboardSession(req.cookies[DASHBOARD_SESSION_COOKIE]) ||
    hasValidDashboardCredentials(String(req.headers.authorization ?? ''))
  if (isDashboardAuthEnabled() && !isSignedIn) {
    return res.status(401).json({ error: { message: 'Unauthorized' } })
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }
  if (req.headers['content-type'] !== 'application/octet-stream') {
    return res.status(415).json({
      error: {
        message: 'Send the file as the request body (application/octet-stream)',
      },
    })
  }

  const filePath = path.join(tmpdir(), `socket-import-${randomUUID()}`)
  try {
    await pipeline(req, createWriteStream(filePath, { mode: 0o600 }))
    await restoreFile(filePath)
    return res.status(200).json({ success: true })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to restore the file'
    return res.status(400).json({ error: { message: explainImportError(message) } })
  } finally {
    await rm(filePath, { force: true })
  }
}
