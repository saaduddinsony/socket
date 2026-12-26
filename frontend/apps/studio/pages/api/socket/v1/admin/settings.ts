import { readSettings } from '@/lib/api/self-hosted/contract/admin'
import { contractRoute } from '@/lib/api/self-hosted/contract/caller'
import { getSocketProjectByRef } from '@/lib/api/self-hosted/metadata'
import { currentStack, runWithDefaultStack } from '@/lib/api/self-hosted/project-stack'

/** GET /socket/v1/admin/settings: how the project is set up. No keys, passwords or secrets. */
export default contractRoute({ needs: 'service', methods: ['GET'] }, async (_req, res) => {
  const ref = currentStack().ref
  // Project names are kept in the default database, whichever project is asked about
  const project = await runWithDefaultStack(() => getSocketProjectByRef(ref)).catch(() => null)
  res.status(200).json(await readSettings(project?.name ?? ref))
})
