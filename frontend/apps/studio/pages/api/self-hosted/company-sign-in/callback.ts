import { NextApiRequest, NextApiResponse } from 'next'

import {
  createDashboardSession,
  DASHBOARD_SESSION_MAX_AGE_SECONDS,
  DASHBOARD_SESSION_COOKIE,
} from '@/lib/api/self-hosted/dashboard-auth'
import {
  callbackUrl,
  claimsWithAddress,
  clearRequestCookie,
  CompanySignInError,
  exchangeCode,
  REQUEST_COOKIE,
  resolveRoleForEmail,
} from '@/lib/api/self-hosted/dashboard-signin/flow'
import { providerJwks } from '@/lib/api/self-hosted/dashboard-signin/jwks'
import { readRequest } from '@/lib/api/self-hosted/dashboard-signin/request-state'
import { readCompanySignIn } from '@/lib/api/self-hosted/dashboard-signin/store'
import { IdTokenError, isMicrosoftIssuer, verifyIdToken } from '@/lib/api/self-hosted/dashboard-signin/verify'
import { callerAddresses } from '@/lib/api/self-hosted/login-guard'
import {
  companyCallbackLockedOut,
  recordFailedCompanyCallback,
  recordGoodCompanyCallback,
} from '@/lib/api/self-hosted/oauth/rate-limit'
import { isSecureOrigin, publicOrigin } from '@/lib/api/self-hosted/oauth/urls'
import { ensureCompanyMember, OtherAccount, recordSignIn, UsePasswordInstead } from '@/lib/api/self-hosted/team/accounts'
import { recordAudit } from '@/lib/api/self-hosted/team/audit'
import { TeamError } from '@/lib/api/self-hosted/team/team-error'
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

  // This endpoint exchanges a code and calls the provider, so one source cannot hammer it with
  // guessed or replayed codes. Only failed callbacks that actually reach the provider are counted
  // (below), against both the claimed address and the gateway peer, so swapping the claimed value
  // does not get round it and empty calls that never reach the provider cost the team nothing.
  const addresses = callerAddresses(req.headers['x-forwarded-for'], req.socket?.remoteAddress)
  if (companyCallbackLockedOut(addresses)) return fail('too many failed callback attempts')

  // A provider that refused (the person cancelled, or consent was denied) comes back with `error`.
  if (value(req.query.error)) return fail(`provider returned ${value(req.query.error)}`)

  const origin = publicOrigin(req.headers)
  if (!isSecureOrigin(origin)) return fail('no secure origin')

  const { provider, domainRules, openOwnerLogins } = readCompanySignIn()
  if (!provider) return fail('no provider configured')

  const request = readRequest(req.cookies[REQUEST_COOKIE], value(req.query.state))
  if (!request) return fail('request cookie missing, expired, or state mismatch')

  const code = value(req.query.code)
  if (!code) return fail('no code returned')

  try {
    const { idToken, accessToken } = await exchangeCode(provider, {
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

    // Some providers keep the address out of the ID token when an access token is issued; read it
    // from userinfo then, for the same subject the ID token named.
    claims = await claimsWithAddress(claims, provider, accessToken)

    const { email, role } = resolveRoleForEmail(claims, { provider, domainRules })
    // The login is bound to the provider account, not to its address. Microsoft gives every app a
    // different `sub` for the same person while `oid` stays, so bind a Microsoft login by `oid`.
    const sub = isMicrosoftIssuer(provider.issuer) && claims.oid ? claims.oid : claims.sub
    const accountId = await ensureCompanyMember(
      email,
      { first_name: claims.given_name, last_name: claims.family_name },
      role,
      { allowOwnerLogins: openOwnerLogins, issuer: provider.issuer, sub }
    )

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

    recordGoodCompanyCallback(addresses)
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
    // A bad or replayed code fails the exchange or the token check: count those against the limit.
    // A verified token that is merely refused a role (CompanySignInError) is hard to forge, but it
    // too only follows a real code exchange, so it is counted. Policy outcomes below are not.
    if (error instanceof IdTokenError) {
      recordFailedCompanyCallback(addresses)
      return fail('id token did not verify', error)
    }
    if (error instanceof CompanySignInError) {
      recordFailedCompanyCallback(addresses)
      return fail(error.message, error)
    }
    // A provider account claiming a login another account opens: held for an owner to rule on. Not
    // a failure to count (a verified token), and nobody is signed in until the owner decides.
    if (error instanceof OtherAccount) {
      console.error(`Company sign-in held for an owner: ${error.message}`)
      res.setHeader('Set-Cookie', cookies)
      return res.redirect(302, '/sign-in?company_error=other_account')
    }
    // These people must finish with their password (two-step on, or an owner/admin login while the
    // owner option is off): send them to the password sign-in, which asks for the code too.
    if (error instanceof UsePasswordInstead) {
      console.error(`Company sign-in sent to password: ${error.message}`)
      res.setHeader('Set-Cookie', cookies)
      return res.redirect(302, '/sign-in?company_error=use_password')
    }
    if (error instanceof TeamError) return fail(error.message, error)
    return fail('unexpected error', error)
  }
}
