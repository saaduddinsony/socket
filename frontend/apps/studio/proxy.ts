import { NextResponse, type NextRequest } from 'next/server'

import { brandImageFor } from '@/lib/api/self-hosted/brand'
import {
  CALLER_HEADER,
  callerHeaderValue,
  DASHBOARD_SESSION_COOKIE,
  FOREIGN_WRITE_MESSAGE,
  isDashboardAuthEnabled,
  isForeignWrite,
  isOAuthDiscoveryRoute,
  isPublicRoute,
  writeSourceOf,
} from '@/lib/api/self-hosted/dashboard-auth'
import { isHostedOnlyPage } from '@/lib/api/self-hosted/hosted-only-pages'
import { callerAddresses, LOCKED_MESSAGE } from '@/lib/api/self-hosted/login-guard'
import { assistantRefusal, decide, isPlainPath, needOf } from '@/lib/api/self-hosted/team/access-rules'
import {
  actionName,
  isKeyViewToRecord,
  isRecordedRefusal,
  isRecordedRequest,
  recordAudit,
} from '@/lib/api/self-hosted/team/audit'
import { resolveCaller } from '@/lib/api/self-hosted/team/resolve'
import { ROLE_HEADER, roleName } from '@/lib/api/self-hosted/team/roles'
import { IS_PLATFORM } from '@/lib/constants'

export const config = {
  // Everything except the compiled static assets, and the import of database files:
  // Next.js buffers the body of every request that passes here and cuts it off at
  // 10 MB, without an error. The import route checks the login itself.
  matcher: '/((?!_next/static/|api/platform/database/[^/]+/import$).*)',
}

// [Joshen] Return 404 for all next.js API endpoints EXCEPT the ones we use in hosted:
const HOSTED_SUPPORTED_API_URLS = [
  '/ai/sql/generate-v4',
  '/ai/sql/policy',
  '/ai/feedback/rate',
  '/ai/code/complete',
  '/ai/sql/cron-v2',
  '/ai/sql/title-v2',
  '/ai/sql/filter-v1',
  '/ai/onboarding/design',
  '/ai/feedback/classify',
  '/ai/docs',
  '/get-ip-address',
  '/get-utc-time',
  '/get-deployment-commit',
  '/check-cname',
  '/generate-attachment-url',
  '/incident-status',
  '/incident-banner',
  '/status-override',
  '/content/graphql',
]

export function proxy(request: NextRequest) {
  if (!IS_PLATFORM) return selfHostedProxy(request)

  if (
    request.nextUrl.pathname.startsWith('/api/') &&
    !HOSTED_SUPPORTED_API_URLS.some((url) => request.nextUrl.pathname.endsWith(url))
  ) {
    return Response.json(
      { success: false, message: 'Endpoint not supported on hosted' },
      { status: 404 }
    )
  }
}

let hasWarnedAboutMissingCredentials = false

/**
 * Self-hosted Studio has full access to the database, so it must never be served without a login.
 * Kong asks for one, but a domain can be pointed directly at the Studio container (easy to do in
 * Dokploy or Coolify), which skips Kong. So Studio checks the same credentials itself.
 */
async function selfHostedProxy(request: NextRequest) {
  const { pathname } = request.nextUrl

  // The rules read addresses as text, so an address must be written the plain way
  if (!isPlainPath(pathname) || !isPlainPath(new URL(request.url).pathname)) {
    return Response.json(
      { message: 'Bad request', error: { message: 'Bad request' } },
      { status: 400 }
    )
  }

  if (isOAuthDiscoveryRoute(pathname)) {
    return Response.json({ error: 'not_found' }, { status: 404 })
  }

  if (request.method === 'GET' && isHostedOnlyPage(pathname)) {
    const home = request.nextUrl.clone()
    home.pathname = '/'
    home.search = ''
    return NextResponse.redirect(home)
  }

  const brandImage = request.method === 'GET' ? brandImageFor(pathname) : null
  if (brandImage) {
    const image = request.nextUrl.clone()
    image.pathname = `/api/self-hosted/brand/${brandImage}`
    image.search = ''
    return NextResponse.redirect(image, 307)
  }

  if (isPublicRoute(pathname)) {
    // These routes check the caller themselves. They are told who is signed in, if anyone is,
    // and can never be handed a made-up identity. Their own Authorization header stays.
    const hasSession = isDashboardAuthEnabled() && request.cookies.has(DASHBOARD_SESSION_COOKIE)
    const claimsSomeone = request.headers.has(CALLER_HEADER) || request.headers.has(ROLE_HEADER)
    if (!hasSession && !claimsSomeone) return

    const headers = new Headers(request.headers)
    headers.delete(CALLER_HEADER)
    headers.delete(ROLE_HEADER)
    if (hasSession) {
      const resolved = await resolveCaller({
        session: request.cookies.get(DASHBOARD_SESSION_COOKIE)?.value,
      })
      const callerHeader = resolved.kind === 'caller' ? callerHeaderValue(resolved.caller.id) : null
      if (callerHeader) headers.set(CALLER_HEADER, callerHeader)
    }
    return NextResponse.next({ request: { headers } })
  }

  if (!isDashboardAuthEnabled()) {
    if (!hasWarnedAboutMissingCredentials) {
      hasWarnedAboutMissingCredentials = true
      console.warn(
        'DASHBOARD_USERNAME and DASHBOARD_PASSWORD are not set for Studio. Anyone who can reach this container directly has full access to the database.'
      )
    }
    return
  }

  const resolved = await resolveCaller({
    session: request.cookies.get(DASHBOARD_SESSION_COOKIE)?.value,
    authorization: request.headers.get('authorization'),
    addresses: callerAddresses(request.headers.get('x-forwarded-for')),
  })
  if (resolved.kind === 'locked') {
    return Response.json({ message: LOCKED_MESSAGE }, { status: 429 })
  }
  if (resolved.kind === 'unavailable') {
    return Response.json(
      {
        message: 'The database is not answering, so sign-ins cannot be checked. Try again shortly.',
      },
      { status: 503 }
    )
  }

  if (resolved.kind === 'none') {
    const isPageRequest =
      request.method === 'GET' &&
      !pathname.startsWith('/api/') &&
      !pathname.startsWith('/_next/') &&
      (request.headers.get('accept') ?? '').includes('text/html')

    if (!isPageRequest) {
      return Response.json({ message: resolved.reason ?? 'Unauthorized' }, { status: 401 })
    }

    const signIn = request.nextUrl.clone()
    signIn.pathname = '/sign-in'
    signIn.search = ''
    const returnTo = `${pathname}${request.nextUrl.search}`
    if (returnTo !== '/') signIn.searchParams.set('returnTo', returnTo)
    return NextResponse.redirect(signIn)
  }

  // The browser sends the session along with requests that other sites make. Only the
  // dashboard's own pages may change anything with it.
  if (
    isForeignWrite({
      ...writeSourceOf(request.method, (name) => request.headers.get(name)),
      hosts: [
        request.headers.get('x-forwarded-host'),
        request.headers.get('host'),
        request.nextUrl.host,
      ],
    })
  ) {
    return Response.json({ message: FOREIGN_WRITE_MESSAGE }, { status: 403 })
  }

  // What this person's role allows, for every route
  const { caller, directory } = resolved
  const decision = decide(caller, needOf(request.method, pathname), directory)
  const keyView = decision.allowed && isKeyViewToRecord(request.method, pathname, caller.id)
  const recorded = keyView || isRecordedRequest(request.method, pathname)
  if (decision.allowed ? recorded : isRecordedRefusal(request.method, pathname)) {
    recordAudit({
      actorId: caller.id,
      actorEmail: caller.email || null,
      actorRole: decision.role ? roleName(decision.role) : null,
      action: keyView ? 'keys.view' : actionName(request.method, pathname),
      method: request.method,
      path: pathname,
      status: decision.allowed ? null : decision.status,
      organizationId: decision.organizationId ?? null,
      projectRef: decision.projectRef ?? null,
      ip: callerAddresses(request.headers.get('x-forwarded-for')).claimed,
      detail: decision.allowed ? {} : { refused: decision.message },
    })
  }
  if (!decision.allowed) {
    return Response.json(
      { message: decision.message, error: { message: decision.message } },
      { status: decision.status }
    )
  }
  const withoutAssistant = assistantRefusal(caller, pathname)
  if (withoutAssistant) {
    return Response.json({ message: withoutAssistant, error: { message: withoutAssistant } }, { status: 403 })
  }

  return NextResponse.next({
    request: { headers: forwardedHeaders(request, caller.id, decision.role) },
  })
}

/**
 * The headers an API route gets. Routes forward some request headers upstream, so they never
 * see the dashboard login or the session, and they are told who is asking by the proxy alone.
 */
function forwardedHeaders(request: NextRequest, callerId?: string, role?: number | null) {
  const headers = new Headers(request.headers)
  headers.delete('authorization')
  headers.delete(CALLER_HEADER)
  headers.delete(ROLE_HEADER)
  const otherCookies = request.cookies
    .getAll()
    .filter((cookie) => cookie.name !== DASHBOARD_SESSION_COOKIE)
    .map((cookie) => `${cookie.name}=${cookie.value}`)
  if (otherCookies.length > 0) headers.set('cookie', otherCookies.join('; '))
  else headers.delete('cookie')

  const callerHeader = callerId ? callerHeaderValue(callerId) : null
  if (callerHeader) headers.set(CALLER_HEADER, callerHeader)
  if (role) headers.set(ROLE_HEADER, String(role))
  return headers
}
