import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import {
  CodeRunnerError,
  getCodeRunnerStatus,
  setCodeRunner,
} from '@/lib/api/self-hosted/code-runner'

// Whether agents of this project may run programs. Like every route under /api/platform it is
// reached with the dashboard login only: no key of a project can switch it on.

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  const fail = (status: number, message: string) =>
    // Studio shows the top-level message of a failed answer
    res.status(status).json({ message, error: { message } })

  try {
    if (req.method === 'GET') return res.status(200).json(await getCodeRunnerStatus())
    if (req.method === 'PATCH') {
      if (typeof req.body?.enabled !== 'boolean') return fail(400, 'Send "enabled": true or false')
      return res.status(202).json(await setCodeRunner(req.body.enabled))
    }
  } catch (error) {
    if (error instanceof CodeRunnerError) return fail(error.status, error.message)
    throw error
  }
  res.setHeader('Allow', ['GET', 'PATCH'])
  return fail(405, `Method ${req.method} Not Allowed`)
}
