import { failure, functionsRoute } from '@/lib/api/self-hosted/functions/route'
import { invokeFunction } from '@/lib/api/self-hosted/functions/runner'
import { getFunction } from '@/lib/api/self-hosted/functions/store'

export const config = { api: { bodyParser: { sizeLimit: '8mb' } } }

/**
 * POST: call the function through the gateway and return what it answered. The key is
 * chosen by name; Studio adds it, so the page never holds the service key for this.
 */
export default functionsRoute(['POST'], async (req, res, { ref, stack }) => {
  const slug = String(req.query.slug)
  if (!(await getFunction(ref, slug))) return failure(res, 404, `There is no function "${slug}"`)

  const { method, path, headers, body, key } = req.body ?? {}
  try {
    const result = await invokeFunction(stack, slug, {
      method,
      path,
      headers: headers && typeof headers === 'object' ? headers : undefined,
      body: typeof body === 'string' ? body : null,
      key: key === 'anon' || key === 'none' ? key : 'service',
    })
    res.status(200).json(result)
  } catch (error) {
    const timedOut = (error as Error)?.name === 'TimeoutError'
    failure(
      res,
      502,
      timedOut
        ? 'The function did not answer in time'
        : 'The functions service could not be reached'
    )
  }
})
