import { importModeOf, importProject, settingsGrant } from '@/lib/api/self-hosted/contract/admin'
import { contractRoute } from '@/lib/api/self-hosted/contract/caller'

export const config = { api: { bodyParser: { sizeLimit: '8mb' } } }

/**
 * POST /socket/v1/admin/import?mode=create|replace&dry_run=true   body: a bundle
 * Writes a bundle into the project as one transaction. "create" stops if something
 * of the same name is already there. "replace" first drops the schemas the bundle
 * brings, with everything in them. Sign-in settings change only when an access token that may
 * write settings comes along as X-Socket-Access-Token.
 */
export default contractRoute({ needs: 'service', methods: ['POST'] }, async (req, res) => {
  const mode = importModeOf(req.query.mode)
  const settings = await settingsGrant(req.headers['x-socket-access-token'])
  // A trial that is asked for in the wrong place must not be the real thing
  const dryRun = req.query.dry_run === 'true' || req.body?.dry_run === true
  res.status(200).json(await importProject(req.body, mode, dryRun, settings))
})
