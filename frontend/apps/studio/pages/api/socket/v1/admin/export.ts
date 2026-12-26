import { exportProject, schemasOf } from '@/lib/api/self-hosted/contract/admin'
import { contractRoute } from '@/lib/api/self-hosted/contract/caller'
import { getSocketProjectByRef } from '@/lib/api/self-hosted/metadata'
import { currentStack, runWithDefaultStack } from '@/lib/api/self-hosted/project-stack'

export const config = { api: { responseLimit: false } }

/**
 * GET /socket/v1/admin/export?seed=true&schemas=public,app
 * The project as a bundle: { format, files: { path: text } }. With seed, small tables
 * bring their rows. Larger ones are named in socket.toml and copied with the rows API.
 */
export default contractRoute({ needs: 'service', methods: ['GET'] }, async (req, res) => {
  const ref = currentStack().ref
  const project = await runWithDefaultStack(() => getSocketProjectByRef(ref)).catch(() => null)
  const bundle = await exportProject({
    seed: req.query.seed === 'true',
    schemas: schemasOf(req.query.schemas),
    projectName: project?.name ?? ref,
  })
  res.status(200).json(bundle)
})
