import { failure, functionsRoute } from '@/lib/api/self-hosted/functions/route'
import { deleteFunction, getFunction, updateFunction } from '@/lib/api/self-hosted/functions/store'

export const config = { api: { bodyParser: { sizeLimit: '8mb' } } }

/** GET one function with its files, PATCH what changed, DELETE it */
export default functionsRoute(['GET', 'PATCH', 'DELETE'], async (req, res, { ref }) => {
  const slug = String(req.query.slug)
  const missing = () => failure(res, 404, `There is no function "${slug}"`)

  if (req.method === 'GET') {
    const fn = await getFunction(ref, slug)
    return fn ? res.status(200).json(fn) : missing()
  }
  if (req.method === 'DELETE') {
    return (await deleteFunction(ref, slug)) ? res.status(200).json({ deleted: slug }) : missing()
  }
  const updated = await updateFunction(ref, slug, req.body ?? {})
  return updated ? res.status(200).json(updated) : missing()
})
