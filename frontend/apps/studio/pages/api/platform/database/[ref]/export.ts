import type { Writable } from 'node:stream'
import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { pipeTool, startPgTool, toSchemaPattern } from '@/lib/api/self-hosted/pg-tools'

export const config = { api: { responseLimit: false } }

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

/** Streams a complete `pg_dump` of one schema. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }

  const schema = typeof req.query.schema === 'string' ? req.query.schema : 'public'
  const includeData = req.query.includeData !== 'false'

  const dump = startPgTool('pg_dump', [
    `--schema=${toSchemaPattern(schema)}`,
    '--no-owner',
    ...(includeData ? [] : ['--schema-only']),
  ])

  // Send headers with the first bytes only, so that a dump that never starts
  // (unknown schema, database down) is an error and not an empty download.
  dump.process.stdout?.once('data', () => {
    const date = new Date().toISOString().split('T')[0]
    const safeName = schema.replace(/[^a-zA-Z0-9_-]/g, '_')
    res.setHeader('Content-Type', 'application/sql; charset=utf-8')
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="socket-export-${safeName}-${date}.sql"`
    )
  })

  try {
    await pipeTool(dump, res as unknown as Writable)
  } catch (error) {
    // Cutting the connection makes the browser report a failed download, instead
    // of saving a partial file that looks complete.
    if (res.headersSent) return void res.destroy()
    const message = error instanceof Error ? error.message : 'Failed to export database'
    return res.status(500).json({ error: { message } })
  }
}
