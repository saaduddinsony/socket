import type { NextApiRequest, NextApiResponse } from 'next'

import { SettingsError } from './project-settings'
import apiWrapper from '@/lib/api/apiWrapper'

type Handler = (req: NextApiRequest, ref: string, id: number) => Promise<unknown>

/** One API route of the MySQL connections: picks the method and turns errors into answers. */
export const mysqlRoute =
  (handlers: Partial<Record<'GET' | 'POST' | 'PATCH' | 'DELETE', Handler>>, created = false) =>
  (req: NextApiRequest, res: NextApiResponse) =>
    apiWrapper(
      req,
      res,
      async () => {
        const handle = handlers[req.method as keyof typeof handlers]
        if (!handle) {
          res.setHeader('Allow', Object.keys(handlers))
          return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
        }
        const id = req.query.id === undefined ? 0 : Number(req.query.id)
        if (!Number.isInteger(id) || id < 0) {
          return res.status(404).json({ error: { message: 'This connection does not exist' } })
        }
        try {
          const answer = await handle(req, req.query.ref as string, id)
          return res.status(created && req.method === 'POST' ? 201 : 200).json(answer ?? {})
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Something went wrong'
          return res
            .status(error instanceof SettingsError ? error.status : 400)
            .json({ error: { message } })
        }
      },
      { withAuth: true }
    )
