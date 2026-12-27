import type { NextApiRequest, NextApiResponse } from 'next'

import { StorageVersionsError } from './storage-versions'
import apiWrapper from '@/lib/api/apiWrapper'

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
type Handler = (req: NextApiRequest, res: NextApiResponse, bucket: string) => Promise<unknown>

/** One value of a query or body field. Storage paths and IDs are never lists. */
export function requiredText(value: unknown, name: string): string {
  if (typeof value !== 'string' || value === '') {
    throw new StorageVersionsError(400, `"${name}" is required`)
  }
  return value
}

/** What a handler returns is the answer. A handler that writes the answer itself returns nothing. */
export function versionsRoute(handlers: Partial<Record<Method, Handler>>) {
  async function handler(req: NextApiRequest, res: NextApiResponse) {
    const run = handlers[req.method as Method]
    if (!run) {
      res.setHeader('Allow', Object.keys(handlers))
      return res.status(405).json({
        data: null,
        error: { message: `Method ${req.method} Not Allowed` },
      })
    }
    try {
      const answer = await run(req, res, requiredText(req.query.id, 'id'))
      if (answer !== undefined) return res.status(200).json(answer)
    } catch (error) {
      if (!(error instanceof StorageVersionsError)) throw error
      return res.status(error.status).json({ error: { message: error.message } })
    }
  }
  return (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)
}
