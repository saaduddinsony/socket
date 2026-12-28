import { describe, expect, it } from 'vitest'

import { isPublicRoute } from './dashboard-auth'

describe('the public routes of a company sign-in', () => {
  it('opens the three addresses the sign-in needs, before the login', () => {
    // Without these open, proxy.ts sends an unauthenticated visitor back to the sign-in page, so a
    // company sign-in can never start.
    expect(isPublicRoute('/api/self-hosted/company-sign-in/available')).toBe(true)
    expect(isPublicRoute('/api/self-hosted/company-sign-in/start')).toBe(true)
    expect(isPublicRoute('/api/self-hosted/company-sign-in/callback')).toBe(true)
  })

  it('keeps setting up the provider behind the owner login', () => {
    // The base route reads and writes the provider configuration (issuer, client id, secret,
    // domain rules); it must never be reachable without the dashboard login.
    expect(isPublicRoute('/api/self-hosted/company-sign-in')).toBe(false)
    expect(isPublicRoute('/api/self-hosted/company-sign-in/')).toBe(false)
    // and nothing outside the three exact names opens (proxy.ts passes the query-stripped path)
    expect(isPublicRoute('/api/self-hosted/company-sign-in/config')).toBe(false)
    expect(isPublicRoute('/api/self-hosted/company-sign-in/available/x')).toBe(false)
  })
})
