import { failure, functionsRoute } from '@/lib/api/self-hosted/functions/route'
import {
  createSchedule,
  deleteSchedule,
  listSchedules,
  updateSchedule,
} from '@/lib/api/self-hosted/functions/store'

/**
 * GET the schedules of a function, POST a new one ({ cron, body? }),
 * PATCH or DELETE one named by `id`.
 */
export default functionsRoute(['GET', 'POST', 'PATCH', 'DELETE'], async (req, res, { ref }) => {
  const slug = String(req.query.slug)
  const id = typeof req.query.id === 'string' ? req.query.id : String(req.body?.id ?? '')

  switch (req.method) {
    case 'GET':
      return res.status(200).json({ schedules: await listSchedules(ref, slug) })
    case 'POST':
      return res.status(201).json(await createSchedule(ref, slug, req.body ?? {}))
    case 'PATCH': {
      const schedule = await updateSchedule(ref, id, req.body ?? {})
      return schedule
        ? res.status(200).json(schedule)
        : failure(res, 404, 'There is no such schedule')
    }
    default:
      return (await deleteSchedule(ref, id))
        ? res.status(200).json({ deleted: id })
        : failure(res, 404, 'There is no such schedule')
  }
})
