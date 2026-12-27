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
  isDashboardAuthEnabled,
  isForeignWrite,
  writeSourceOf,
} from '@/lib/api/self-hosted/dashboard-auth'
import { callerAddresses, LOCKED_MESSAGE } from '@/lib/api/self-hosted/login-guard'
import { restoreFile } from '@/lib/api/self-hosted/pg-tools'
import { decide, needOf } from '@/lib/api/self-hosted/team/access-rules'
import { recordAudit } from '@/lib/api/self-hosted/team/audit'
import { resolveCaller } from '@/lib/api/self-hosted/team/resolve'
import { roleName } from '@/lib/api/self-hosted/team/roles'

// The body is the file itself, streamed to disk
export const config = { api: { bodyParser: false } }

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  // proxy.ts does this for all other routes, but it cannot pass on large bodies
  if (isDashboardAuthEnabled()) {
    const pathname = (req.url ?? '').split('?')[0]
    const addresses = callerAddresses(req.headers['x-forwarded-for'], req.socket?.remoteAddress)
    const resolved = await resolveCaller({
      session: req.cookies[DASHBOARD_SESSION_COOKIE],
      authorization: String(req.headers.authorization ?? ''),
      addresses,
    })
    if (resolved.kind === 'locked') {
      return res.status(429).json({ error: { message: LOCKED_MESSAGE } })
    }
    if (resolved.kind === 'unavailable') {
      return res.status(503).json({ error: { message: 'The database is not answering' } })
    }
    if (resolved.kind === 'none') {
      return res.status(401).json({ error: { message: resolved.reason ?? 'Unauthorized' } })
    }

    const header = (name: string) => {
      const value = req.headers[name]
      return Array.isArray(value) ? value[0] : value
    }
    if (isForeignWrite(writeSourceOf(req.method, header))) {
      return res.status(403).json({ error: { message: FOREIGN_WRITE_MESSAGE } })
    }

    // The same role check the proxy makes for every other route
    const { caller, directory } = resolved
    const decision = decide(caller, needOf(req.method ?? 'POST', pathname), directory)
    recordAudit({
      actorId: caller.id,
      actorEmail: caller.email || null,
      actorRole: decision.role ? roleName(decision.role) : null,
      action: 'database.import',
      method: req.method,
      path: pathname,
      status: decision.allowed ? null : decision.status,
      organizationId: decision.organizationId ?? null,
      projectRef: decision.projectRef ?? null,
      ip: addresses.claimed,
      detail: decision.allowed ? {} : { refused: decision.message },
    })
    if (!decision.allowed) {
      return res.status(decision.status).json({ error: { message: decision.message } })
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
