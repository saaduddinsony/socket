import { NextApiRequest, NextApiResponse } from 'next'

import {
  companySignInStatus,
  connectProvider,
  removeDomainRule,
  removeProvider,
  setDomainRule,
} from '@/lib/api/self-hosted/dashboard-signin/config'
import { isServerOwner } from '@/lib/api/self-hosted/team/directory'
import { audit, requireCaller, sendError } from '@/lib/api/self-hosted/team/request'
import { TeamError } from '@/lib/api/self-hosted/team/team-error'
import { IS_PLATFORM } from '@/lib/constants'

/**
 * Company sign-in for the dashboard, which only an owner may change. The shared login keeps
 * working whatever is set here.
 *   GET                                      the provider and domain rules (never the secret)
 *   POST { action: 'connect', issuer, clientId, clientSecret }   trust a provider
 *   POST { action: 'domain-rule', domain, role, org? }           a role for a domain
 *   DELETE { action: 'provider' }            stop trusting the provider
 *   DELETE { action: 'domain-rule', domain } remove one rule
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (IS_PLATFORM) return res.status(404).json({ error: { message: 'Not found' } })

  try {
    const caller = await requireCaller(req)
    if (!isServerOwner(caller)) {
      throw new TeamError(403, 'Only an owner can change company sign-in')
    }

    if (req.method === 'GET') {
      return res.status(200).json(companySignInStatus())
    }

    if (req.method === 'POST') {
      const action = req.body?.action
      if (action === 'connect') {
        const status = await connectProvider(req.body)
        audit(req, caller, { action: 'company_sign_in.connect', detail: { issuer: status.issuer } })
        return res.status(200).json(status)
      }
      if (action === 'domain-rule') {
        const status = setDomainRule(req.body)
        audit(req, caller, { action: 'company_sign_in.domain_rule', detail: { domain: req.body?.domain } })
        return res.status(200).json(status)
      }
      throw new TeamError(400, 'Unknown action')
    }

    if (req.method === 'DELETE') {
      const action = req.body?.action
      if (action === 'domain-rule') {
        const status = removeDomainRule(req.body?.domain)
        audit(req, caller, { action: 'company_sign_in.domain_rule_removed', detail: { domain: req.body?.domain } })
        return res.status(200).json(status)
      }
      const status = removeProvider()
      audit(req, caller, { action: 'company_sign_in.removed' })
      return res.status(200).json(status)
    }

    return res.status(405).json({ error: { message: 'Method not allowed' } })
  } catch (error) {
    return sendError(res, error, req)
  }
}
