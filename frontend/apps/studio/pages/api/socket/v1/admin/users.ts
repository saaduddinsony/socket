import { readUsers, writeUsers } from '@/lib/api/self-hosted/contract/admin'
import { contractRoute } from '@/lib/api/self-hosted/contract/caller'

export const config = { api: { bodyParser: { sizeLimit: '8mb' }, responseLimit: false } }

/**
 * GET  /socket/v1/admin/users?limit=500&after=<next>
 * POST /socket/v1/admin/users { users, quiet?: true }
 * Copies users with their password hashes, so they sign in on another install
 * with the password they have.
 */
export default contractRoute({ needs: 'service', methods: ['GET', 'POST'] }, async (req, res) => {
  if (req.method === 'GET') {
    return res.status(200).json(await readUsers(req.query.after, req.query.limit))
  }
  res.status(200).json(await writeUsers(req.body?.users, req.body?.quiet === true))
})
