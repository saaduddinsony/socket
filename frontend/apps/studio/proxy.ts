import { NextResponse, type NextRequest } from 'next/server'

import {
  DASHBOARD_SESSION_COOKIE,
  FOREIGN_WRITE_MESSAGE,
  hasValidDashboardCredentials,
  hasValidDashboardSession,
  isDashboardAuthEnabled,
  isForeignWrite,
  isOAuthDiscoveryRoute,
  isPublicRoute,
  writeSourceOf,
} from '@/lib/api/self-hosted/dashboard-auth'
import { isHostedOnlyPage } from '@/lib/api/self-hosted/hosted-only-pages'
import { callerAddresses, guardedLogin, LOCKED_MESSAGE } from '@/lib/api/self-hosted/login-guard'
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
  '/api/integrations/stripe-sync',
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
function selfHostedProxy(request: NextRequest) {
  const { pathname } = request.nextUrl

  if (isOAuthDiscoveryRoute(pathname)) {
    return Response.json({ error: 'not_found' }, { status: 404 })
  }

  if (request.method === 'GET' && isHostedOnlyPage(pathname)) {
    const home = request.nextUrl.clone()
    home.pathname = '/'
    home.search = ''
    return NextResponse.redirect(home)
  }

  if (isPublicRoute(pathname)) return

  if (!isDashboardAuthEnabled()) {
    if (!hasWarnedAboutMissingCredentials) {
      hasWarnedAboutMissingCredentials = true
      console.warn(
        'DASHBOARD_USERNAME and DASHBOARD_PASSWORD are not set for Studio. Anyone who can reach this container directly has full access to the database.'
      )
    }
    return
  }

  const hasSession = hasValidDashboardSession(request.cookies.get(DASHBOARD_SESSION_COOKIE)?.value)
  let isSignedIn = hasSession

  // Scripts and older gateways can still send the login with each request. Wrong ones count
  // as failed sign-ins, so this is no way around the limit of the sign-in page.
  const authorization = request.headers.get('authorization')
  if (!isSignedIn && /^Basic\s/i.test(authorization ?? '')) {
    const check = guardedLogin(callerAddresses(request.headers.get('x-forwarded-for')), () =>
      hasValidDashboardCredentials(authorization)
    )
    if (check === 'locked') return Response.json({ message: LOCKED_MESSAGE }, { status: 429 })
    isSignedIn = check === 'ok'
  }

  if (!isSignedIn) {
    const isPageRequest =
      request.method === 'GET' &&
      !pathname.startsWith('/api/') &&
      !pathname.startsWith('/_next/') &&
      (request.headers.get('accept') ?? '').includes('text/html')

    if (!isPageRequest) return Response.json({ message: 'Unauthorized' }, { status: 401 })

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

  // API routes forward some request headers upstream, so don't let them see the dashboard login
  // or the session
  const headers = new Headers(request.headers)
  headers.delete('authorization')
  const otherCookies = request.cookies
    .getAll()
    .filter((cookie) => cookie.name !== DASHBOARD_SESSION_COOKIE)
    .map((cookie) => `${cookie.name}=${cookie.value}`)
  if (otherCookies.length > 0) headers.set('cookie', otherCookies.join('; '))
  else headers.delete('cookie')
  return NextResponse.next({ request: { headers } })
}
