import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import {
  getPoolerStatus,
  PoolerError,
  savePooler,
  turnOffPooler,
  type PoolerStatus,
} from '@/lib/api/self-hosted/pooler'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  const { method } = req

  try {
    switch (method) {
      case 'GET':
        return res.status(200).json(answer(await getPoolerStatus()))
      case 'PATCH':
        return await handlePatch(req, res)
      default:
        res.setHeader('Allow', ['GET', 'PATCH'])
        return res.status(405).json({ error: { message: `Method ${method} Not Allowed` } })
    }
  } catch (error) {
    if (error instanceof PoolerError) {
      // Studio shows the top-level message of a failed answer
      return res
        .status(error.status)
        .json({ message: error.message, error: { message: error.message } })
    }
    throw error
  }
}

/**
 * `project` keeps the shape Supabase's dashboard knows, filled with what is true on this
 * server. `socket` is what the Connection pooler page reads.
 */
function answer(status: PoolerStatus) {
  return {
    project: {
      db_port: status.outside?.transactionPort ?? status.inside?.transactionPort ?? null,
      pool_mode: 'transaction',
      default_pool_size: status.settings.poolSize,
      max_client_conn: status.settings.maxClients,
      pgbouncer_enabled: status.enabled,
      pgbouncer_status:
        status.state === 'running'
          ? 'ENABLED'
          : status.state === 'starting'
            ? 'COMING_UP'
            : 'DISABLED',
    },
    socket: status,
  }
}

async function handlePatch(req: NextApiRequest, res: NextApiResponse) {
  const body = req.body && typeof req.body === 'object' ? req.body : {}
  if (typeof body.enabled !== 'boolean') {
    const message = 'Send "enabled": true or false'
    return res.status(400).json({ message, error: { message } })
  }
  const status = body.enabled ? await savePooler(body.settings ?? {}) : await turnOffPooler()
  return res.status(200).json(answer(status))
}
