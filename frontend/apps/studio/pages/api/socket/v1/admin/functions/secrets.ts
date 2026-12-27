import { contractRoute } from '@/lib/api/self-hosted/contract/caller'
import { deleteSecrets, listSecrets, setSecrets } from '@/lib/api/self-hosted/functions/store'
import { currentStack } from '@/lib/api/self-hosted/project-stack'

const METHODS = ['GET', 'POST', 'DELETE']

/**
 * /socket/v1/admin/functions/secrets
 * GET     the names of the project's secrets, never their values
 * POST    { secrets: [{ name, value }] } sets or replaces some
 * DELETE  { names: [...] } removes some
 */
export default contractRoute({ needs: 'service', methods: METHODS }, async (req, res) => {
  const ref = currentStack().ref
  if (req.method === 'POST') {
    return res.status(200).json({ secrets: await setSecrets(ref, req.body?.secrets) })
  }
  if (req.method === 'DELETE') {
    return res.status(200).json({ secrets: await deleteSecrets(ref, req.body?.names) })
  }
  res.status(200).json({ secrets: await listSecrets(ref) })
})
