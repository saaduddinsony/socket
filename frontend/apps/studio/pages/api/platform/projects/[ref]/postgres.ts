import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { confirms, sendBackupError } from '@/lib/api/self-hosted/backups-http'
import {
  checkPostgresMove,
  getPostgresVersion,
  removePostgresCopy,
  startPostgresMove,
  undoPostgresMove,
} from '@/lib/api/self-hosted/postgres-version'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

/**
 * The Postgres version of a project.
 * GET   which one it runs, what the last check found and how far a move is
 * POST  {"action": "check"}        looks whether the project can move, changes nothing
 *       {"action": "move"}         moves it to the newest version
 *       {"action": "undo"}         back to the database from before the move
 *       {"action": "remove-copy"}  removes the database that is not in use
 * The last three take the project offline or remove data, so they are confirmed with its ID.
 */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  const ref = String(req.query.ref)
  const body = (req.body ?? {}) as { action?: string; confirm?: string }

  try {
    if (req.method === 'GET') return res.status(200).json(await getPostgresVersion(ref))
    if (req.method !== 'POST') {
      res.setHeader('Allow', ['GET', 'POST'])
      return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
    }

    if ((await getPostgresVersion(ref)).shared) {
      throw new Error(
        'This project is of the older kind that shares the database of the default project. It moves together with that one.'
      )
    }
    if (body.action === 'check') return res.status(200).json(await checkPostgresMove())

    const actions = {
      move: startPostgresMove,
      undo: undoPostgresMove,
      'remove-copy': removePostgresCopy,
    }
    const action = Object.hasOwn(actions, body.action ?? '')
      ? actions[body.action as keyof typeof actions]
      : null
    if (!action) throw new Error('action must be check, move, undo or remove-copy')
    if (!(await confirms(body.confirm, ref))) {
      throw new Error('Confirm with the ID of the project')
    }
    await action()
    return res.status(202).json({ started: true })
  } catch (error) {
    return sendBackupError(res, error)
  }
}
