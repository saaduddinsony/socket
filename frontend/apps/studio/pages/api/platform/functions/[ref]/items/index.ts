import { functionsRoute } from '@/lib/api/self-hosted/functions/route'
import {
  createFunction,
  functionStats,
  listFunctions,
  listSchedules,
} from '@/lib/api/self-hosted/functions/store'

export const config = { api: { bodyParser: { sizeLimit: '8mb' } } }

/** GET: the project's functions with their requests of the last 24 hours. POST: create one. */
export default functionsRoute(['GET', 'POST'], async (req, res, { ref }) => {
  if (req.method === 'POST') return res.status(201).json(await createFunction(ref, req.body ?? {}))

  const [functions, stats, schedules] = await Promise.all([
    listFunctions(ref),
    functionStats(ref),
    listSchedules(ref),
  ])
  res.status(200).json({
    functions: functions.map((fn) => ({
      ...fn,
      stats: stats.find((item) => item.slug === fn.slug) ?? null,
      schedules: schedules.filter((item) => item.slug === fn.slug && item.enabled).length,
    })),
  })
})
