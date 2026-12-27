import { functionsRoute } from '@/lib/api/self-hosted/functions/route'
import { functionsStatus } from '@/lib/api/self-hosted/functions/runner'

/** GET: whether the project's functions service answers, and where functions are called */
export default functionsRoute(['GET'], async (req, res, { ref, stack }) => {
  const status = await functionsStatus(stack)
  res.status(200).json({
    ...status,
    project: ref,
    // A project without its own API runs its functions in the default project
    shared: typeof req.query.ref === 'string' && req.query.ref !== ref,
  })
})
