import { NextApiRequest, NextApiResponse } from 'next'

import { getSavedContent } from '@/lib/api/self-hosted/saved-content'
import { savedQueriesRoute } from '@/lib/api/self-hosted/saved-queries'
import { getSnippet } from '@/lib/api/snippets.utils'

export default savedQueriesRoute(handler)

async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
  queriesOf: string,
  seesSql: boolean
) {
  const { method } = req

  switch (method) {
    case 'GET':
      return handleGetAll(req, res, queriesOf, seesSql)
    default:
      res.setHeader('Allow', ['GET'])
      res.status(405).json({ data: null, error: { message: `Method ${method} Not Allowed` } })
  }
}

const handleGetAll = async (
  req: NextApiRequest,
  res: NextApiResponse,
  queriesOf: string,
  seesSql: boolean
) => {
  try {
    const saved = await getSavedContent(req.query.ref as string, req.query.id as string)
    if (saved) return res.status(200).json(saved)

    const snippet = await getSnippet(queriesOf, req.query.id as string)
    if (!seesSql) {
      return res
        .status(403)
        .json({ message: 'Opening a saved query needs the Developer role for this project.' })
    }

    return res.status(200).json(snippet)
  } catch (error) {
    if (error instanceof Error && error.message.includes('not found')) {
      return res.status(404).json({ message: 'Content not found.' })
    }
    return res.status(500).json({ data: null, error: { message: 'Internal Server Error' } })
  }
}
