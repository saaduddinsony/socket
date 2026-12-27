import { paths } from 'api-types'
import { NextApiRequest, NextApiResponse } from 'next'

import { savedQueriesRoute } from '@/lib/api/self-hosted/saved-queries'
import { withoutSql } from '@/lib/api/self-hosted/team/withheld'
import { getFolders, getSnippets } from '@/lib/api/snippets.utils'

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
    case 'PATCH':
      return handlePatch(req, res)
    default:
      res.setHeader('Allow', ['GET', 'PATCH'])
      res.status(405).json({ data: null, error: { message: `Method ${method} Not Allowed` } })
  }
}

type GetRequestData =
  paths['/platform/projects/{ref}/content/folders/{id}']['get']['parameters']['query']
type GetResponseData =
  paths['/platform/projects/{ref}/content/folders/{id}']['get']['responses']['200']['content']['application/json']

const handleGetAll = async (
  req: NextApiRequest,
  res: NextApiResponse<GetResponseData>,
  queriesOf: string,
  seesSql: boolean
) => {
  const params = req.query as GetRequestData
  const folderId = (req.query.id as string) ?? null

  const folders = await getFolders(queriesOf, folderId)
  const { cursor, snippets } = await getSnippets(queriesOf, {
    searchTerm: params?.name,
    cursor: params?.cursor,
    folderId: folderId,
    limit: params?.limit ? Number(params.limit) : undefined,
    sort: params?.sort_by,
    sortOrder: params?.sort_order,
  })

  return res.status(200).json({
    data: { folders: folders, contents: seesSql ? snippets : withoutSql(snippets) },
    cursor,
  })
}

type PatchResponseData =
  paths['/platform/projects/{ref}/content/folders/{id}']['patch']['responses']['200']['content']

const handlePatch = async (req: NextApiRequest, res: NextApiResponse<PatchResponseData>) => {
  // Platform specific endpoint
  return res.status(200).json({} as never)
}
