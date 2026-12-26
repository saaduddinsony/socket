import { NextResponse, type NextRequest } from 'next/server'

import {
  hasValidDashboardCredentials,
  isDashboardAuthEnabled,
  isOAuthDiscoveryRoute,
  isPublicRoute,
} from '@/lib/api/self-hosted/dashboard-auth'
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

  if (!hasValidDashboardCredentials(request.headers.get('authorization'))) {
    return Response.json(
      { message: 'Unauthorized' },
      {
        status: 401,
        headers: { 'WWW-Authenticate': 'Basic realm="Socket Studio"' },
      }
    )
  }

  // API routes forward some request headers upstream, so don't let them see the dashboard login
  const headers = new Headers(request.headers)
  headers.delete('authorization')
  return NextResponse.next({ request: { headers } })
}
