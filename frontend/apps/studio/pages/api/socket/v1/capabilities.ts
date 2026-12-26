import { readCapabilities } from '@/lib/api/self-hosted/contract/admin'
import { contractRoute } from '@/lib/api/self-hosted/contract/caller'

/** GET /socket/v1/capabilities: what this install can do. Any key of the project may read it. */
export default contractRoute({ needs: 'anon', methods: ['GET'] }, async (_req, res) => {
  res.status(200).json(await readCapabilities())
})
