import { paths } from 'api-types'
import { NextApiRequest, NextApiResponse } from 'next'

import { savedQueriesRoute } from '@/lib/api/self-hosted/saved-queries'
import { getSnippets } from '@/lib/api/snippets.utils'

export default savedQueriesRoute(handler)

async function handler(req: NextApiRequest, res: NextApiResponse, queriesOf: string) {
  const { method } = req

  switch (method) {
    case 'GET':
      return handleGetAll(req, res, queriesOf)
    default:
      res.setHeader('Allow', ['GET'])
      res.status(405).json({ data: null, error: { message: `Method ${method} Not Allowed` } })
  }
}

type GetRequestData = paths['/platform/projects/{ref}/content/count']['get']['parameters']['query']

const handleGetAll = async (
  req: NextApiRequest,
  res: NextApiResponse,
  queriesOf: string
) => {
  const params = req.query as GetRequestData

  try {
    const { snippets } = await getSnippets(queriesOf, {
      searchTerm: params?.name,
    })
    if (params?.name) {
      return res.status(200).json({
        count: snippets.length,
      })
    } else {
      return res.status(200).json({
        shared: snippets.filter((s) => s.visibility === 'project').length,
        favorites: snippets.filter((s) => s.favorite).length,
        private: snippets.filter((s) => s.visibility === 'user').length,
      })
    }
  } catch (error: any) {
    console.error('Error fetching snippets:', error)
    return res.status(500).json({ message: error?.message ?? 'Failed to get count' })
  }
}
