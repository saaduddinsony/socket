import { describe, expect, it } from 'vitest'

import { ROLE } from '../team/roles'
import {
  buildAuthorizeUrl,
  CompanySignInError,
  callbackUrl,
  resolveRoleForEmail,
} from './flow'
import type { Provider } from './store'
import type { IdTokenClaims } from './verify'

const provider: Provider = {
  issuer: 'https://idp.example.com',
  clientId: 'socket-client',
  clientSecret: 'secret-value',
  authorizationEndpoint: 'https://idp.example.com/authorize',
  tokenEndpoint: 'https://idp.example.com/token',
  jwksUri: 'https://idp.example.com/jwks',
  discoveredAt: '2026-01-01T00:00:00.000Z',
}

const claims = (over: Partial<IdTokenClaims> = {}): IdTokenClaims => ({
  sub: 'user-1',
  email: 'person@acme.com',
  emailVerified: true,
  ...over,
})

describe('buildAuthorizeUrl', () => {
  it('carries code flow, PKCE, state and nonce', () => {
    const url = new URL(
      buildAuthorizeUrl(provider, {
        redirectUri: 'https://socket.example.com/api/self-hosted/company-sign-in/callback',
        state: 'the-state',
        nonce: 'the-nonce',
        challenge: 'the-challenge',
      })
    )
    expect(url.origin + url.pathname).toBe('https://idp.example.com/authorize')
    expect(url.searchParams.get('response_type')).toBe('code')
    expect(url.searchParams.get('client_id')).toBe('socket-client')
    expect(url.searchParams.get('redirect_uri')).toBe(
      'https://socket.example.com/api/self-hosted/company-sign-in/callback'
    )
    expect(url.searchParams.get('scope')).toBe('openid email profile')
    expect(url.searchParams.get('state')).toBe('the-state')
    expect(url.searchParams.get('nonce')).toBe('the-nonce')
    expect(url.searchParams.get('code_challenge')).toBe('the-challenge')
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
  })

  it('keeps any query the authorize endpoint already has', () => {
    const withQuery: Provider = {
      ...provider,
      authorizationEndpoint: 'https://idp.example.com/authorize?audience=api',
    }
    const url = new URL(
      buildAuthorizeUrl(withQuery, {
        redirectUri: 'https://socket.example.com/cb',
        state: 's',
        nonce: 'n',
        challenge: 'c',
      })
    )
    expect(url.searchParams.get('audience')).toBe('api')
    expect(url.searchParams.get('response_type')).toBe('code')
  })
})

describe('callbackUrl', () => {
  it('appends the callback path once, without a double slash', () => {
    expect(callbackUrl('https://socket.example.com')).toBe(
      'https://socket.example.com/api/self-hosted/company-sign-in/callback'
    )
    expect(callbackUrl('https://socket.example.com/')).toBe(
      'https://socket.example.com/api/self-hosted/company-sign-in/callback'
    )
  })
})

describe('resolveRoleForEmail', () => {
  const dedicated = { provider: { orgClaim: undefined }, domainRules: [{ domain: 'acme.com', role: 'developer' as const }] }

  it('grants the rule role on a dedicated issuer when the domain matches', () => {
    expect(resolveRoleForEmail(claims(), dedicated)).toEqual({
      email: 'person@acme.com',
      role: ROLE.DEVELOPER,
    })
  })

  it('refuses an address whose domain has no rule', () => {
    expect(() => resolveRoleForEmail(claims({ email: 'person@other.com' }), dedicated)).toThrow(
      CompanySignInError
    )
  })

  it('refuses an unverified email', () => {
    expect(() => resolveRoleForEmail(claims({ emailVerified: false }), dedicated)).toThrow(
      CompanySignInError
    )
  })

  it('refuses when no email is present', () => {
    expect(() => resolveRoleForEmail(claims({ email: undefined }), dedicated)).toThrow(
      CompanySignInError
    )
  })

  describe('a provider anyone can sign up at (org claim)', () => {
    const google = {
      provider: { orgClaim: 'hd' as const },
      domainRules: [{ domain: 'acme.com', role: 'read_only' as const, org: 'acme.com' }],
    }

    it('grants the role when the hosted domain matches the rule org', () => {
      expect(resolveRoleForEmail(claims({ hd: 'acme.com' }), google)).toEqual({
        email: 'person@acme.com',
        role: ROLE.READ_ONLY,
      })
    })

    it('refuses when the hosted domain is a different organization', () => {
      expect(() => resolveRoleForEmail(claims({ hd: 'evil.com' }), google)).toThrow(
        CompanySignInError
      )
    })

    it('refuses when the token carries no organization claim at all', () => {
      expect(() => resolveRoleForEmail(claims({ hd: undefined }), google)).toThrow(
        CompanySignInError
      )
    })

    it('matches a Microsoft tenant id regardless of case', () => {
      const ms = {
        provider: { orgClaim: 'tid' as const },
        domainRules: [{ domain: 'acme.com', role: 'developer' as const, org: 'ABC-123-DEF' }],
      }
      expect(resolveRoleForEmail(claims({ tid: 'abc-123-def' }), ms)).toEqual({
        email: 'person@acme.com',
        role: ROLE.DEVELOPER,
      })
    })
  })
})
