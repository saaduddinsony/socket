import { NextApiRequest, NextApiResponse } from 'next'

import { discover } from '@/lib/api/self-hosted/dashboard-signin/discovery'
import { providerJwks } from '@/lib/api/self-hosted/dashboard-signin/jwks'
import { readCompanySignIn } from '@/lib/api/self-hosted/dashboard-signin/store'
import { isServerOwner } from '@/lib/api/self-hosted/team/directory'
import { audit, requireCaller, sendError } from '@/lib/api/self-hosted/team/request'
import { TeamError } from '@/lib/api/self-hosted/team/team-error'
import { IS_PLATFORM } from '@/lib/constants'

/**
 * The "try it" button on the company sign-in settings page. An owner runs it to check that the
 * saved provider is still reachable and correctly set up, before anyone relies on it.
 *
 * It is read-only: it fetches the provider's discovery document afresh (confirming the issuer still
 * matches and the endpoints are reachable public https addresses, or the one allowed host) and then
 * its signing keys (confirming the key set is reachable and not empty). It writes no configuration
 * and touches no session, so a misconfigured or unreachable provider can never lock the team out —
 * the shared owner login keeps working regardless.
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (IS_PLATFORM) return res.status(404).json({ error: { message: 'Not found' } })

  try {
    const caller = await requireCaller(req)
    if (!isServerOwner(caller)) {
      throw new TeamError(403, 'Only an owner can test company sign-in')
    }
    if (req.method !== 'POST') {
      return res.status(405).json({ error: { message: 'Method not allowed' } })
    }

    const { provider } = readCompanySignIn()
    if (!provider) {
      throw new TeamError(400, 'Connect a provider first, then test it.')
    }

    // A fresh round-trip, never the cache: the point is to catch a provider that has moved,
    // stopped answering, or rotated its keys since it was connected.
    const found = await discover(provider.issuer)
    const keys = await providerJwks(found.jwksUri, { fresh: true })

    audit(req, caller, { action: 'company_sign_in.tested', detail: { issuer: found.issuer } })

    return res.status(200).json({
      ok: true,
      issuer: found.issuer,
      authorizationEndpoint: found.authorizationEndpoint,
      tokenEndpoint: found.tokenEndpoint,
      jwksUri: found.jwksUri,
      keyCount: keys.length,
    })
  } catch (error) {
    return sendError(res, error, req)
  }
}
