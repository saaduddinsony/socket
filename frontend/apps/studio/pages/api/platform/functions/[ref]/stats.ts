import { functionsRoute } from '@/lib/api/self-hosted/functions/route'
import { functionStats, hourlyStats } from '@/lib/api/self-hosted/functions/store'

/** GET: requests and errors of the last 24 hours, per function and per hour */
export default functionsRoute(['GET'], async (_req, res, { ref }) => {
  const [functions, hours] = await Promise.all([functionStats(ref), hourlyStats(ref)])
  res.status(200).json({ functions, hours })
})
