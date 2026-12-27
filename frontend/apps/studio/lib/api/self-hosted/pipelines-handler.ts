import type { NextApiRequest, NextApiResponse } from 'next'

import { AddressError } from './pipelines/addresses'
import { DestinationError } from './pipelines/destinations/types'
import { PipelineError } from './pipelines/pipelines'
import apiWrapper from '@/lib/api/apiWrapper'

type Handlers = Partial<
  Record<
    'GET' | 'POST' | 'PATCH' | 'DELETE',
    (req: NextApiRequest, ref: string) => Promise<unknown>
  >
>

/** One API route of the pipelines: picks the method and turns errors into answers. */
export const pipelinesRoute = (handlers: Handlers) => (req: NextApiRequest, res: NextApiResponse) =>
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
        return res.status(200).json(await handle(req, req.query.ref as string))
      } catch (error) {
        if (error instanceof PipelineError) {
          return res.status(error.status).json({ message: error.message })
        }
        if (error instanceof DestinationError || error instanceof AddressError) {
          return res.status(400).json({ message: error.message })
        }
        console.error('Pipeline request failed:', error)
        return res
          .status(500)
          .json({ message: error instanceof Error ? error.message : 'Something went wrong' })
      }
    },
    { withAuth: true }
  )
