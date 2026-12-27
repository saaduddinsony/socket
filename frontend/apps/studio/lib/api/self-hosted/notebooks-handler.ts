import type { NextApiRequest, NextApiResponse } from 'next'

import { NotebookError } from './notebooks'
import { PgMetaDatabaseError } from './types'
import apiWrapper from '@/lib/api/apiWrapper'

type Handlers = Partial<
  Record<
    'GET' | 'POST' | 'PATCH' | 'DELETE',
    (req: NextApiRequest, ref: string) => Promise<unknown>
  >
>

/** One API route of the notebooks: picks the method and turns errors into answers. */
export const notebooksRoute = (handlers: Handlers) => (req: NextApiRequest, res: NextApiResponse) =>
  apiWrapper(
    req,
    res,
    async () => {
      const handle = handlers[req.method as keyof Handlers]
      if (!handle) {
        res.setHeader('Allow', Object.keys(handlers))
        return res.status(405).json({ message: `Method ${req.method} Not Allowed` })
      }
      try {
        const answer = await handle(req, req.query.ref as string)
        return res.status(200).json(answer ?? {})
      } catch (error) {
        if (error instanceof NotebookError) {
          return res.status(error.status).json({ message: error.message })
        }
        if (error instanceof PgMetaDatabaseError) {
          return res
            .status(error.statusCode)
            .json({ message: error.message, formattedError: error.formattedError })
        }
        console.error('Notebook request failed:', error)
        return res
          .status(500)
          .json({ message: error instanceof Error ? error.message : 'Something went wrong' })
      }
    },
    { withAuth: true }
  )
