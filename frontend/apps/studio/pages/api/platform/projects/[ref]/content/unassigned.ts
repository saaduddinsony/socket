import { NextApiRequest, NextApiResponse } from 'next'
import { z } from 'zod'

import { savedQueriesRoute } from '@/lib/api/self-hosted/saved-queries'
import { assignSnippets, getUnassignedSnippets } from '@/lib/api/snippets.utils'

export default savedQueriesRoute(handler)

const bodySchema = z.object({ ids: z.array(z.string().uuid()).min(1).max(1000) })

/**
 * Saved queries from before every project had its own, and putting them into this project.
 * For owners of the server only, see access-rules.ts.
 */
async function handler(req: NextApiRequest, res: NextApiResponse, queriesOf: string) {
  switch (req.method) {
    case 'GET':
      return res.status(200).json({ data: await getUnassignedSnippets() })
    case 'POST': {
      const body = bodySchema.safeParse(req.body)
      if (!body.success) {
        return res.status(400).json({ error: { message: 'Choose the queries to move' } })
      }
      return res.status(200).json({ moved: await assignSnippets(queriesOf, body.data.ids) })
    }
    default:
      res.setHeader('Allow', ['GET', 'POST'])
      return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }
}
