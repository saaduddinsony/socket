import { NextApiRequest, NextApiResponse } from 'next'

import { pgMetaHeaders } from '@/lib/api/self-hosted/util'
import apiWrapper from '@/lib/api/apiWrapper'
import { executeProjectSql } from '@/lib/api/self-hosted/project-role'
import { PgMetaDatabaseError } from '@/lib/api/self-hosted/types'

export default (req: NextApiRequest, res: NextApiResponse) =>
  apiWrapper(req, res, handler, { withAuth: true })

async function handler(req: NextApiRequest, res: NextApiResponse) {
  const { method } = req

  switch (method) {
    case 'POST':
      return handlePost(req, res)
    default:
      res.setHeader('Allow', ['POST'])
      res.status(405).json({ error: { message: `Method ${method} Not Allowed` } })
  }
}

const handlePost = async (req: NextApiRequest, res: NextApiResponse) => {
  const { query } = req.body
  const headers = pgMetaHeaders(req.headers)
  const { data, error } = await executeProjectSql({ query, headers })

  if (error) {
    if (error instanceof PgMetaDatabaseError) {
      const { statusCode, message, formattedError } = error
      return res.status(statusCode).json({ message, formattedError })
    }
    const { message } = error
    return res.status(500).json({ message, formattedError: message })
  } else {
    return res.status(200).json(data)
  }
}
