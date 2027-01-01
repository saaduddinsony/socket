import { NextApiRequest, NextApiResponse } from 'next'

import { fetchGet } from '@/data/fetchers'
import { seesData, withoutArguments } from '@/lib/api/self-hosted/team/withheld'
import { pgMetaHeaders } from '@/lib/api/self-hosted/util'
import apiWrapper from '@/lib/api/apiWrapper'
import { PG_META_URL } from '@/lib/constants'

export default (req: NextApiRequest, res: NextApiResponse) =>
  apiWrapper(req, res, handler, { withAuth: true })

async function handler(req: NextApiRequest, res: NextApiResponse) {
  const { method } = req

  switch (method) {
    case 'GET':
      return handleGetAll(req, res)
    default:
      res.setHeader('Allow', ['GET'])
      res.status(405).json({ error: { message: `Method ${method} Not Allowed` } })
  }
}

const handleGetAll = async (req: NextApiRequest, res: NextApiResponse) => {
  const headers = pgMetaHeaders(req.headers)
  const response = await fetchGet(`${PG_META_URL}/triggers`, { headers })

  if (response.error) {
    const { code, message } = response.error
    return res.status(code).json({ message })
  } else {
    return res.status(200).json(seesData(req) ? response : withoutArguments(response))
  }
}
