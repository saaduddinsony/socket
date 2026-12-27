import { functionsRoute } from '@/lib/api/self-hosted/functions/route'
import { readLogs } from '@/lib/api/self-hosted/functions/store'

const text = (value: unknown) => (typeof value === 'string' ? value : undefined)

/** GET: the newest log lines of a function, `before=<id>` for older ones */
export default functionsRoute(['GET'], async (req, res, { ref }) => {
  const lines = await readLogs(ref, String(req.query.slug), {
    before: text(req.query.before),
    limit: Number(req.query.limit) || undefined,
    level: text(req.query.level),
    kind: text(req.query.kind),
    search: text(req.query.search),
  })
  res.status(200).json({ lines })
})
