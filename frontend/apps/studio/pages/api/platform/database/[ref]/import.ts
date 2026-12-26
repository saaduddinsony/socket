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
  FOREIGN_WRITE_MESSAGE,
  hasValidDashboardCredentials,
  hasValidDashboardSession,
  isDashboardAuthEnabled,
  isForeignWrite,
  writeSourceOf,
} from '@/lib/api/self-hosted/dashboard-auth'
import { callerAddresses, guardedLogin, LOCKED_MESSAGE } from '@/lib/api/self-hosted/login-guard'
import { restoreFile } from '@/lib/api/self-hosted/pg-tools'

// The body is the file itself, streamed to disk
export const config = { api: { bodyParser: false } }

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  // proxy.ts does this for all other routes, but it cannot pass on large bodies
  if (isDashboardAuthEnabled()) {
    let isSignedIn = hasValidDashboardSession(req.cookies[DASHBOARD_SESSION_COOKIE])
    const authorization = String(req.headers.authorization ?? '')
    if (!isSignedIn && /^Basic\s/i.test(authorization)) {
      const check = guardedLogin(
        callerAddresses(req.headers['x-forwarded-for'], req.socket?.remoteAddress),
        () => hasValidDashboardCredentials(authorization)
      )
      if (check === 'locked') return res.status(429).json({ error: { message: LOCKED_MESSAGE } })
      isSignedIn = check === 'ok'
    }
    if (!isSignedIn) return res.status(401).json({ error: { message: 'Unauthorized' } })

    const header = (name: string) => {
      const value = req.headers[name]
      return Array.isArray(value) ? value[0] : value
    }
    if (isForeignWrite(writeSourceOf(req.method, header))) {
      return res.status(403).json({ error: { message: FOREIGN_WRITE_MESSAGE } })
    }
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
