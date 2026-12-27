import { contractRoute } from '@/lib/api/self-hosted/contract/caller'
import { runtimeDocument, runtimeEtag } from '@/lib/api/self-hosted/functions/store'
import { currentStack } from '@/lib/api/self-hosted/project-stack'

/**
 * GET /socket/v1/admin/functions/runtime: every function of the project with its files,
 * and the project's secrets. The functions service asks for it every few seconds and
 * sends the `etag` it has as `If-None-Match`; nothing changed is answered with 304.
 */
export default contractRoute({ needs: 'service', methods: ['GET'] }, async (req, res) => {
  const ref = currentStack().ref
  const etag = await runtimeEtag(ref)
  if (req.headers['if-none-match'] === etag) return res.status(304).end()
  res.status(200).json(await runtimeDocument(ref, etag))
})
