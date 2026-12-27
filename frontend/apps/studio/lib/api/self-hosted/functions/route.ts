// The frame of a dashboard route for functions. The dashboard login is checked before
// any route runs (proxy.ts); this adds the project, the method check and error answers.

import type { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '../../apiWrapper'
import { currentStack, type ProjectStack } from '../project-stack'

type Handler = (
  req: NextApiRequest,
  res: NextApiResponse,
  context: { ref: string; stack: ProjectStack }
) => Promise<unknown>

export function failure(res: NextApiResponse, status: number, message: string) {
  // Studio's pages read the top-level `message`, older code reads `error.message`
  return res.status(status).json({ message, error: { message } })
}

export function functionsRoute(methods: string[], handler: Handler) {
  return (req: NextApiRequest, res: NextApiResponse) =>
    apiWrapper(req, res, async () => {
      if (!methods.includes(req.method ?? '')) {
        res.setHeader('Allow', methods)
        return failure(res, 405, `Method ${req.method} Not Allowed`)
      }
      const stack = currentStack()
      const asked = typeof req.query.ref === 'string' ? req.query.ref : 'default'
      // A project of the old kind shares the default project's API, and so its functions
      const ref = stack.ref
      try {
        await handler(req, res, { ref, stack })
      } catch (error) {
        if (res.headersSent) return void res.end()
        const known = error as { name?: string; message?: string }
        if (known?.name === 'ContractInputError') return failure(res, 400, known.message ?? '')
        console.error(`Functions route failed for project ${asked}:`, error)
        return failure(res, 500, known?.message || 'The request failed')
      }
    })
}
