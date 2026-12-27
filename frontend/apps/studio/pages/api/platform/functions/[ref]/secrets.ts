import { functionsRoute } from '@/lib/api/self-hosted/functions/route'
import { deleteSecrets, listSecrets, setSecrets } from '@/lib/api/self-hosted/functions/store'

/**
 * GET the names of the project's secrets (never the values), POST { secrets: [{ name, value }] }
 * to set some, DELETE { names: [...] } to remove some.
 */
export default functionsRoute(['GET', 'POST', 'DELETE'], async (req, res, { ref }) => {
  if (req.method === 'POST') {
    return res.status(200).json({ secrets: await setSecrets(ref, req.body?.secrets) })
  }
  if (req.method === 'DELETE') {
    return res.status(200).json({ secrets: await deleteSecrets(ref, req.body?.names) })
  }
  res.status(200).json({ secrets: await listSecrets(ref) })
})
