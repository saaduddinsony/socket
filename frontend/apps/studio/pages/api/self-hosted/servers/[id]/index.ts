import { NextApiRequest, NextApiResponse } from 'next'

import {
  ClusterError,
  MAIN_SERVER_ID,
  removeServer,
  updateServer,
} from '@/lib/api/self-hosted/cluster'
import { projectsOnServer } from '@/lib/api/self-hosted/metadata'
import { IS_PLATFORM } from '@/lib/constants'

/**
 * PATCH `{ name?, location?, coordinates? }`: change how a joined server is shown.
 * DELETE: remove a joined server. Its link ends at once and its key stops working.
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (IS_PLATFORM) return res.status(404).json({ error: { message: 'Not found' } })
  res.setHeader('Cache-Control', 'no-store')
  const id = String(Array.isArray(req.query.id) ? req.query.id[0] : req.query.id)

  try {
    if (id === MAIN_SERVER_ID) {
      throw new ClusterError(
        400,
        'The main server is set up in its .env file (SOCKET_SERVER_LOCATION) and cannot be removed.'
      )
    }
    if (req.method === 'PATCH') {
      const { name, location, coordinates } = req.body ?? {}
      return res.status(200).json(await updateServer(id, { name, location, coordinates }))
    }
    if (req.method === 'DELETE') {
      // Its link is the only way to that data: removing the server would strand it
      const held = await projectsOnServer(id)
      if (held.length > 0) {
        const live = held.filter((project) => !project.removed_at).map((project) => project.name)
        throw new ClusterError(
          409,
          live.length > 0
            ? `This server runs ${live.length === 1 ? 'the project' : 'the projects'} ${live.join(', ')}. Delete ${live.length === 1 ? 'it' : 'them'} first, or keep the server.`
            : 'This server still holds the data of a deleted project, which is kept for 7 days. Remove the server after that.'
        )
      }
      await removeServer(id)
      return res.status(200).json({ id, removed: true })
    }
    res.setHeader('Allow', ['PATCH', 'DELETE'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  } catch (error) {
    const status = error instanceof ClusterError ? error.status : 500
    const message = error instanceof Error ? error.message : 'Something went wrong'
    return res.status(status).json({ message, error: { message } })
  }
}
