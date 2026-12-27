import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import {
  dropSafetyCopy,
  getOtherServerKeys,
  restoreBackup,
  restoreToMoment,
  restoreToNewProject,
  undoRestore,
} from '@/lib/api/self-hosted/backups'
import { confirms, sendBackupError } from '@/lib/api/self-hosted/backups-http'
import {
  createSocketProject,
  DEFAULT_ORGANIZATION_SLUG,
  waitForProjectStack,
} from '@/lib/api/self-hosted/metadata'
import { requireAdministratorOf } from '@/lib/api/self-hosted/team/request'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

/**
 * POST    restores a backup, or the state of a chosen moment: over this project's data, or
 *         into a new project
 * PUT     undoes the last restore
 * DELETE  removes the data kept from before the last restore
 * GET     the keys of the server a restored backup came from
 */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  const ref = String(req.query.ref)
  const body = (req.body ?? {}) as {
    name?: string
    /** In place of a name: a point in time, such as 2026-01-31T14:05:00Z */
    moment?: string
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
        const what = body.moment !== undefined ? { moment: body.moment } : name
        if (body.target === 'new-project') {
          const projectName = String(body.projectName ?? '').trim()
          if (!projectName) throw new Error('The new project needs a name')
          await requireAdministratorOf(req, body.organizationSlug || DEFAULT_ORGANIZATION_SLUG)
          await restoreToNewProject(what, projectName, async (wanted, postgres) => {
            const created = await createSocketProject({
              name: wanted,
              organizationSlug: body.organizationSlug,
              postgres,
            })
            await waitForProjectStack(created.ref)
            return created
          })
          return res.status(202).json({ started: true })
        }
        // Replacing a project's data is asked for by its ID, never by accident
        if (!(await confirms(body.confirm, ref))) {
          return res.status(400).json({
            error: { message: 'Confirm the restore with the ID of the project it replaces' },
          })
        }
        if (typeof what === 'string') await restoreBackup(what)
        else await restoreToMoment(what.moment)
        return res.status(202).json({ started: true })
      }

      case 'PUT':
        await undoRestore()
        return res.status(202).json({ started: true })

      case 'DELETE':
        if (!(await confirms(body.confirm, ref))) {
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
