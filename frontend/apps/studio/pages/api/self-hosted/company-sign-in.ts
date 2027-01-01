import { NextApiRequest, NextApiResponse } from 'next'

import {
  companySignInStatus,
  connectProvider,
  removeDomainRule,
  removeProvider,
  setDomainRule,
  setOpenOwnerLogins,
} from '@/lib/api/self-hosted/dashboard-signin/config'
import { settleCompanyWaiting } from '@/lib/api/self-hosted/dashboard-signin/store'
import {
  elevatedPasswordlessEmails,
  endSessions,
  getAccount,
  withOwnerChoiceLock,
} from '@/lib/api/self-hosted/team/accounts'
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
 *   POST { action: 'owner-logins', allowed }  let company sign-in open owner/admin logins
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
      if (action === 'owner-logins') {
        const allowed = req.body?.allowed === true
        // The check and the write run under the owner-choice lock, shared with raising a role, so a
        // role cannot be raised to elevated between the check and the write and strand the person.
        const status = await withOwnerChoiceLock(async () => {
          // Turning it off while a passwordless company login holds an elevated role would lock that
          // person out of their administrator or owner login, so refuse and name them.
          if (!allowed) {
            const stranded = await elevatedPasswordlessEmails()
            if (stranded.length > 0) {
              throw new TeamError(
                409,
                `These people sign in with the company provider and would be locked out of their administrator or owner login: ${stranded.join(
                  ', '
                )}. Give them a password or a lower role first.`
              )
            }
          }
          return setOpenOwnerLogins(allowed)
        })
        audit(req, caller, {
          action: 'company_sign_in.owner_logins',
          detail: { allowed: status.openOwnerLogins },
        })
        return res.status(200).json(status)
      }
      if (action === 'let-in' || action === 'turn-away') {
        // An owner decides on a provider account that claimed an existing login's address. The
        // account is named by the hash the page was shown; a stale page (somebody else waits now)
        // is refused. Letting it in binds it and ends the login's sessions, so whoever held the
        // login before is signed out.
        const login = typeof req.body?.login === 'string' ? req.body.login : ''
        const accountMark = typeof req.body?.account === 'string' ? req.body.account : ''
        if (!login || !accountMark) throw new TeamError(400, 'Name the login and the account.')
        const letIn = action === 'let-in'
        // The login may have been removed since the page loaded. Let nothing bind to a login that is
        // gone: drop the stale waiting entry and refuse, so the owner reloads a current page.
        if (letIn && !(await getAccount(login))) {
          settleCompanyWaiting(login, accountMark, false)
          throw new TeamError(409, 'That login no longer exists. Load the page again.')
        }
        const outcome = settleCompanyWaiting(login, accountMark, letIn)
        if ('conflict' in outcome) throw new TeamError(409, outcome.conflict)
        if (letIn) await endSessions(login)
        audit(req, caller, {
          action: letIn ? 'company_sign_in.let_in' : 'company_sign_in.turned_away',
          detail: { member: outcome.email },
        })
        return res.status(200).json(companySignInStatus())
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
