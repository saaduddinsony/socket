import { NextApiRequest, NextApiResponse } from 'next'

import {
  buildAuthorizeUrl,
  callbackUrl,
  requestCookie,
} from '@/lib/api/self-hosted/dashboard-signin/flow'
import { beginRequest } from '@/lib/api/self-hosted/dashboard-signin/request-state'
import { readCompanySignIn } from '@/lib/api/self-hosted/dashboard-signin/store'
import { isSecureOrigin, publicOrigin } from '@/lib/api/self-hosted/oauth/urls'
import { IS_PLATFORM } from '@/lib/constants'

/**
 * Starts a company sign-in: makes the signed request state, stores it in a cookie, and sends the
 * browser to the provider. Anyone may reach it; it only starts a sign-in, and nothing is granted
 * until the callback has checked the provider's answer. When nothing is set up, or the server has
 * no secure address to be reached at, it falls back to the ordinary sign-in page.
 */
export default function handler(req: NextApiRequest, res: NextApiResponse) {
  if (IS_PLATFORM) return res.status(404).json({ error: { message: 'Not found' } })
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }

  const back = (reason: string) => res.redirect(302, `/sign-in?company_error=${reason}`)

  const { provider } = readCompanySignIn()
  if (!provider) return back('not_configured')

  const origin = publicOrigin(req.headers)
  if (!isSecureOrigin(origin)) return back('insecure')

  const returnTo = Array.isArray(req.query.returnTo) ? req.query.returnTo[0] : req.query.returnTo
  const begun = beginRequest(returnTo)
  if (!begun) return back('unavailable')

  res.setHeader('Set-Cookie', requestCookie(begun.cookie, origin.startsWith('https:')))
  return res.redirect(
    302,
    buildAuthorizeUrl(provider, {
      redirectUri: callbackUrl(origin),
      state: begun.state,
      nonce: begun.nonce,
      challenge: begun.challenge,
    })
  )
}
