import { readRows, writeRows } from '@/lib/api/self-hosted/contract/admin'
import { contractRoute } from '@/lib/api/self-hosted/contract/caller'

export const config = { api: { bodyParser: { sizeLimit: '8mb' }, responseLimit: false } }

/**
 * GET  /socket/v1/admin/rows?table=schema.table&limit=1000&after=<next>
 * POST /socket/v1/admin/rows { table, rows, on_conflict?: "error" | "skip" }
 * Copies the rows of a table a page at a time, past row security.
 */
export default contractRoute({ needs: 'service', methods: ['GET', 'POST'] }, async (req, res) => {
  if (req.method === 'GET') {
    return res.status(200).json(await readRows(req.query.table, req.query.after, req.query.limit))
  }
  res.status(200).json(await writeRows(req.body?.table, req.body?.rows, req.body?.on_conflict))
})
