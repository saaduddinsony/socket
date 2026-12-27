import { NextApiRequest, NextApiResponse } from 'next'

import {
  createDashboardSession,
  DASHBOARD_SESSION_MAX_AGE_SECONDS,
  DASHBOARD_SESSION_COOKIE,
} from '@/lib/api/self-hosted/dashboard-auth'
import {
  callbackUrl,
  clearRequestCookie,
  CompanySignInError,
  exchangeCode,
  REQUEST_COOKIE,
  resolveRoleForEmail,
} from '@/lib/api/self-hosted/dashboard-signin/flow'
import { providerJwks } from '@/lib/api/self-hosted/dashboard-signin/jwks'
import { readRequest } from '@/lib/api/self-hosted/dashboard-signin/request-state'
import { readCompanySignIn } from '@/lib/api/self-hosted/dashboard-signin/store'
import { IdTokenError, verifyIdToken } from '@/lib/api/self-hosted/dashboard-signin/verify'
import { isSecureOrigin, publicOrigin } from '@/lib/api/self-hosted/oauth/urls'
import { ensureCompanyMember, recordSignIn } from '@/lib/api/self-hosted/team/accounts'
import { recordAudit } from '@/lib/api/self-hosted/team/audit'
import { IS_PLATFORM } from '@/lib/constants'

const value = (input: string | string[] | undefined) =>
  (Array.isArray(input) ? input[0] : input) ?? ''

/**
 * The provider sends the browser back here with a code. The signed cookie ties the answer to the
 * sign-in this server started, the ID token is checked in full, and only then is the address
 * turned into a dashboard role and a session opened. Every failure clears the cookie and returns
 * to the sign-in page with one neutral marker; the reason is logged on the server, not shown.
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (IS_PLATFORM) return res.status(404).json({ error: { message: 'Not found' } })
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }

  const secure = (publicOrigin(req.headers) ?? '').startsWith('https:')
  const cookies: string[] = [clearRequestCookie(secure)]
  const fail = (logReason: string, error?: unknown) => {
    console.error(`Company sign-in did not complete: ${logReason}`, error ?? '')
    res.setHeader('Set-Cookie', cookies)
    return res.redirect(302, '/sign-in?company_error=failed')
  }

  // A provider that refused (the person cancelled, or consent was denied) comes back with `error`.
  if (value(req.query.error)) return fail(`provider returned ${value(req.query.error)}`)

  const origin = publicOrigin(req.headers)
  if (!isSecureOrigin(origin)) return fail('no secure origin')

  const { provider, domainRules } = readCompanySignIn()
  if (!provider) return fail('no provider configured')

  const request = readRequest(req.cookies[REQUEST_COOKIE], value(req.query.state))
  if (!request) return fail('request cookie missing, expired, or state mismatch')

  const code = value(req.query.code)
  if (!code) return fail('no code returned')

  try {
    const idToken = await exchangeCode(provider, {
      code,
      verifier: request.verifier,
      redirectUri: callbackUrl(origin),
    })

    const verifyWith = async (fresh: boolean) =>
      verifyIdToken(idToken, {
        issuer: provider.issuer,
        clientId: provider.clientId,
        jwks: await providerJwks(provider.jwksUri, { fresh }),
        nonce: request.nonce,
      })
    let claims
    try {
      claims = await verifyWith(false)
    } catch (error) {
      // Keys rotate: if the cached set did not verify the token, fetch fresh keys and try once more.
      if (error instanceof IdTokenError) claims = await verifyWith(true)
      else throw error
    }

    const { email, role } = resolveRoleForEmail(claims, { provider, domainRules })
    const accountId = await ensureCompanyMember(email, {}, role)

    const session = createDashboardSession(Date.now(), accountId)
    if (!session) return fail('no dashboard session key')

    cookies.push(
      [
        `${DASHBOARD_SESSION_COOKIE}=${session}`,
        'Path=/',
        'HttpOnly',
        'SameSite=Lax',
        `Max-Age=${DASHBOARD_SESSION_MAX_AGE_SECONDS}`,
        ...(secure ? ['Secure'] : []),
      ].join('; ')
    )
    res.setHeader('Set-Cookie', cookies)

    await recordSignIn(accountId).catch(() => {})
    recordAudit({
      actorId: accountId,
      actorEmail: email,
      action: 'sign_in',
      method: 'GET',
      path: '/api/self-hosted/company-sign-in/callback',
      ip: value(req.headers['x-forwarded-for']) || req.socket?.remoteAddress || null,
      detail: { via: 'company_sign_in', issuer: provider.issuer },
    })
    return res.redirect(302, request.returnTo)
  } catch (error) {
    if (error instanceof IdTokenError) return fail('id token did not verify', error)
    if (error instanceof CompanySignInError) return fail(error.message, error)
    return fail('unexpected error', error)
  }
}
