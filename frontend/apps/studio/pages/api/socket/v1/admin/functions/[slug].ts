import { contractRoute, fail } from '@/lib/api/self-hosted/contract/caller'
import {
  createFunction,
  deleteFunction,
  getFunction,
  updateFunction,
} from '@/lib/api/self-hosted/functions/store'
import { currentStack } from '@/lib/api/self-hosted/project-stack'

export const config = { api: { bodyParser: { sizeLimit: '8mb' } } }

/**
 * /socket/v1/admin/functions/<slug>
 * GET     the function with its files
 * PUT     deploy: create it or replace what is sent
 * DELETE  remove it
 */
const METHODS = ['GET', 'PUT', 'DELETE']

export default contractRoute({ needs: 'service', methods: METHODS }, async (req, res) => {
  const ref = currentStack().ref
  const slug = String(req.query.slug)
  const missing = () => fail(res, 404, `There is no function "${slug}"`, 'not_found')

  if (req.method === 'GET') {
    const fn = await getFunction(ref, slug)
    return fn ? res.status(200).json(fn) : missing()
  }
  if (req.method === 'DELETE') {
    return (await deleteFunction(ref, slug)) ? res.status(200).json({ deleted: slug }) : missing()
  }
  const updated = await updateFunction(ref, slug, req.body ?? {})
  if (updated) return res.status(200).json(updated)
  res.status(201).json(await createFunction(ref, { ...(req.body ?? {}), slug }))
})
