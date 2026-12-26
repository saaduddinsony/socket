import { applySchema } from '@/lib/api/self-hosted/contract/admin'
import { contractRoute } from '@/lib/api/self-hosted/contract/caller'

export const config = { api: { bodyParser: { sizeLimit: '8mb' } } }

/**
 * POST /socket/v1/admin/schema/apply { sql, dry_run? }
 * Runs the SQL as one transaction: all of it, or none. With dry_run it is checked
 * against the database and rolled back.
 */
export default contractRoute({ needs: 'service', methods: ['POST'] }, async (req, res) => {
  res.status(200).json(await applySchema(req.body?.sql, req.body?.dry_run === true))
})
