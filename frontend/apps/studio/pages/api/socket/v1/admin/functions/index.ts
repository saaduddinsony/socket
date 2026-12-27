import { contractRoute } from '@/lib/api/self-hosted/contract/caller'
import { createFunction, listFunctions } from '@/lib/api/self-hosted/functions/store'
import { currentStack } from '@/lib/api/self-hosted/project-stack'

export const config = { api: { bodyParser: { sizeLimit: '8mb' } } }

/**
 * GET /socket/v1/admin/functions: the project's functions, without their files.
 * POST: create one from { slug, name?, verify_jwt?, entrypoint?, files: { path: content } }.
 */
export default contractRoute({ needs: 'service', methods: ['GET', 'POST'] }, async (req, res) => {
  const ref = currentStack().ref
  if (req.method === 'GET') return res.status(200).json({ functions: await listFunctions(ref) })
  res.status(201).json(await createFunction(ref, req.body ?? {}))
})
