import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import {
  dropSafetyCopy,
  getOtherServerKeys,
  restoreBackup,
  restoreToNewProject,
  undoRestore,
} from '@/lib/api/self-hosted/backups'
import { sendBackupError } from '@/lib/api/self-hosted/backups-http'
import { createSocketProject, waitForProjectStack } from '@/lib/api/self-hosted/metadata'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

/**
 * POST    restores a backup: over this project's data, or into a new project
 * PUT     undoes the last restore
 * DELETE  removes the data kept from before the last restore
 * GET     the keys of the server a restored backup came from
 */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  const ref = String(req.query.ref)
  const body = (req.body ?? {}) as {
    name?: string
    target?: string
    confirm?: string
    projectName?: string
    organizationSlug?: string
  }

  try {
    switch (req.method) {
      case 'GET':
        return res.status(200).json({ keys: await getOtherServerKeys() })

      case 'POST': {
        const name = String(body.name ?? '')
        if (body.target === 'new-project') {
          const projectName = String(body.projectName ?? '').trim()
          if (!projectName) throw new Error('The new project needs a name')
          await restoreToNewProject(name, projectName, async (wanted) => {
            const created = await createSocketProject({
              name: wanted,
              organizationSlug: body.organizationSlug,
            })
            await waitForProjectStack(created.ref)
            return created
          })
          return res.status(202).json({ started: true })
        }
        // Replacing a project's data is asked for by its ID, never by accident
        if (body.confirm !== ref) {
          return res.status(400).json({
            error: { message: 'Confirm the restore with the ID of the project it replaces' },
          })
        }
        await restoreBackup(name)
        return res.status(202).json({ started: true })
      }

      case 'PUT':
        await undoRestore()
        return res.status(202).json({ started: true })

      case 'DELETE':
        if (body.confirm !== ref) {
          return res.status(400).json({
            error: { message: 'Confirm with the ID of the project' },
          })
        }
        return res.status(200).json({ removed: await dropSafetyCopy() })

      default:
        res.setHeader('Allow', ['GET', 'POST', 'PUT', 'DELETE'])
        return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
    }
  } catch (error) {
    return sendBackupError(res, error)
  }
}
