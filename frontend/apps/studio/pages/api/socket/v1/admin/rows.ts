import { readRows, writeQuietRows, writeRows } from '@/lib/api/self-hosted/contract/admin'
import { contractRoute } from '@/lib/api/self-hosted/contract/caller'
import { exactBody } from '@/lib/api/self-hosted/contract/exact-json'

export const config = { api: { bodyParser: false, responseLimit: false } }

/**
 * GET  /socket/v1/admin/rows?table=schema.table&limit=1000&after=<next>
 * POST /socket/v1/admin/rows { table, rows, on_conflict?: "error" | "skip" }
 * Copies the rows of a table a page at a time, past row security. With "quiet": true no trigger
 * of the project runs, and "parts" can hold the rows of several tables: see contract/quiet.ts.
 */
export default contractRoute({ needs: 'service', methods: ['GET', 'POST'] }, async (req, res) => {
  if (req.method === 'GET') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    return res.status(200).send(await readRows(req.query.table, req.query.after, req.query.limit))
  }
  const body = await exactBody(req)
  if (body.quiet === true) return res.status(200).json(await writeQuietRows(body))
  res.status(200).json(await writeRows(body.table, body.rows, body.on_conflict))
})
