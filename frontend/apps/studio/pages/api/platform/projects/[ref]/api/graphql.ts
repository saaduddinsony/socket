import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { stackEnv } from '@/lib/api/self-hosted/project-stack'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  const { method } = req

  switch (method) {
    case 'POST':
      return handleGet(req, res)

    default:
      res.setHeader('Allow', ['POST'])
      res.status(405).json({ data: null, error: { message: `Method ${method} Not Allowed` } })
  }
}

const handleGet = async (req: NextApiRequest, res: NextApiResponse) => {
  const authorizationHeader = req.headers['x-graphql-authorization']

  const response = await fetch(`${stackEnv().SUPABASE_URL}/graphql/v1`, {
    method: 'POST',
    headers: {
      apikey: stackEnv().SUPABASE_SERVICE_KEY!,
      Authorization:
        (Array.isArray(authorizationHeader) ? authorizationHeader[0] : authorizationHeader) ??
        `Bearer ${stackEnv().SUPABASE_ANON_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(req.body),
  })
  if (response.ok) {
    const data = await response.json()

    return res.status(200).json(data)
  }

  // PostgREST answers PGRST106 while the graphql_public schema is not exposed. Say what to
  // do about it instead of a bare 500.
  const failure = await response.json().catch(() => null)
  if (failure?.code === 'PGRST106') {
    const message =
      'GraphQL is not exposed yet. Add graphql_public to the exposed schemas in the Data API settings, then try again.'
    return res.status(400).json({ errors: [{ message }], error: { message } })
  }

  return res.status(500).json({ error: { message: 'Internal Server Error' } })
}
