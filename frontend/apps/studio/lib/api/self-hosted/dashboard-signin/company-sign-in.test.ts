import os from 'node:os'
import path from 'node:path'
import { mkdtempSync, readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../oauth/safe-fetch', async (orig) => {
  const actual = (await orig()) as object
  return { ...actual, fetchPublicJson: vi.fn() }
})

import { fetchPublicJson } from '../oauth/safe-fetch'
import {
  companySignInStatus,
  connectProvider,
  removeProvider,
  setDomainRule,
  setOpenOwnerLogins,
} from './config'
import { readCompanySignIn } from './store'

const SECRET = 'a-very-secret-client-secret'
let folder: string

const wellKnown = (issuer: string) => ({
  issuer,
  authorization_endpoint: `${issuer}/authorize`,
  token_endpoint: `${issuer}/token`,
  jwks_uri: `${issuer}/jwks`,
})

beforeEach(() => {
  folder = mkdtempSync(path.join(os.tmpdir(), 'socket-company-signin-'))
  vi.stubEnv('SOCKET_INTEGRATION_SECRETS_DIR', folder)
  vi.mocked(fetchPublicJson).mockReset()
})
afterEach(() => vi.unstubAllEnvs())

describe('company sign-in configuration', () => {
  it('discovers a provider and saves it, but never shows the secret', async () => {
    vi.mocked(fetchPublicJson).mockResolvedValueOnce(wellKnown('https://id.acme.com'))
    const status = await connectProvider({
      issuer: 'https://id.acme.com',
      clientId: 'client-123',
      clientSecret: SECRET,
    })
    expect(status).toMatchObject({ configured: true, issuer: 'https://id.acme.com', clientId: 'client-123', needsOrg: false })
    expect(JSON.stringify(status)).not.toContain(SECRET)
    // kept in the server's own file, out of SQL and backups
    expect(readFileSync(path.join(folder, '.socket-company-sign-in.json'), 'utf8')).toContain(SECRET)
    // the asked for /.well-known/openid-configuration of that issuer
    expect(vi.mocked(fetchPublicJson).mock.calls[0][0]).toBe(
      'https://id.acme.com/.well-known/openid-configuration'
    )
  })

  it('keeps the issuer exactly as the provider publishes it, trailing slash and all (Auth0)', async () => {
    // Auth0 publishes its issuer with a trailing slash and stamps it that way into every token's
    // iss. Trimming it would make every sign-in fail the exact-match check, so it is kept as-is.
    const published = 'https://acme.us.auth0.com/'
    vi.mocked(fetchPublicJson).mockResolvedValueOnce({
      issuer: published,
      authorization_endpoint: 'https://acme.us.auth0.com/authorize',
      token_endpoint: 'https://acme.us.auth0.com/oauth/token',
      jwks_uri: 'https://acme.us.auth0.com/.well-known/jwks.json',
    })
    // The owner may type the issuer without the slash; discovery still asks the right well-known URL
    // and stores the provider's own form.
    const status = await connectProvider({
      issuer: 'https://acme.us.auth0.com',
      clientId: 'client-123',
      clientSecret: SECRET,
    })
    expect(status.issuer).toBe(published)
    expect(vi.mocked(fetchPublicJson).mock.calls[0][0]).toBe(
      'https://acme.us.auth0.com/.well-known/openid-configuration'
    )
  })

  it('discovers and stores the userinfo endpoint when the provider publishes one', async () => {
    vi.mocked(fetchPublicJson).mockResolvedValueOnce({
      ...wellKnown('https://id.acme.com'),
      userinfo_endpoint: 'https://id.acme.com/userinfo',
    })
    await connectProvider({ issuer: 'https://id.acme.com', clientId: 'c', clientSecret: SECRET })
    expect(readCompanySignIn().provider?.userinfoEndpoint).toBe('https://id.acme.com/userinfo')
  })

  it('refuses a provider that names a different issuer', async () => {
    vi.mocked(fetchPublicJson).mockResolvedValueOnce(wellKnown('https://evil.example.com'))
    await expect(
      connectProvider({ issuer: 'https://id.acme.com', clientId: 'c', clientSecret: SECRET })
    ).rejects.toThrow(/different issuer/)
    expect(companySignInStatus().configured).toBe(false)
  })

  it('refuses an issuer that is not a public https address', async () => {
    await expect(
      connectProvider({ issuer: 'http://localhost/id', clientId: 'c', clientSecret: SECRET })
    ).rejects.toThrow(/https/)
    expect(vi.mocked(fetchPublicJson)).not.toHaveBeenCalled()
  })

  it('refuses a provider on a private name unless the owner named that host', async () => {
    await expect(
      connectProvider({ issuer: 'https://keycloak.corp.internal', clientId: 'c', clientSecret: SECRET })
    ).rejects.toThrow(/https/)
    expect(vi.mocked(fetchPublicJson)).not.toHaveBeenCalled()
  })

  it("accepts a company's own provider on the one host the owner named in the environment", async () => {
    vi.stubEnv('SOCKET_COMPANY_SIGN_IN_ALLOWED_HOST', 'keycloak.corp.internal')
    vi.mocked(fetchPublicJson).mockResolvedValueOnce(wellKnown('https://keycloak.corp.internal'))
    const status = await connectProvider({
      issuer: 'https://keycloak.corp.internal',
      clientId: 'client-123',
      clientSecret: SECRET,
    })
    expect(status).toMatchObject({ configured: true, issuer: 'https://keycloak.corp.internal' })
    // the owner's host is threaded to the guarded fetch so it may resolve to a private address
    expect(vi.mocked(fetchPublicJson).mock.calls[0][1]).toMatchObject({
      allowHost: 'keycloak.corp.internal',
    })
  })

  describe('domain rules', () => {
    const connect = (issuer: string) => {
      vi.mocked(fetchPublicJson).mockResolvedValueOnce(wellKnown(issuer))
      return connectProvider({ issuer, clientId: 'c', clientSecret: SECRET })
    }

    it('grants only Read-only or Developer, never a higher role', async () => {
      await connect('https://id.acme.com')
      expect(() => setDomainRule({ domain: 'acme.com', role: 'administrator' })).toThrow(
        /Read-only or Developer/
      )
      expect(() => setDomainRule({ domain: 'acme.com', role: 'owner' })).toThrow()
      const status = setDomainRule({ domain: 'acme.com', role: 'developer' })
      expect(status.domainRules).toEqual([{ domain: 'acme.com', role: 'developer' }])
    })

    it('needs the organization for a provider anyone can sign up at', async () => {
      await connect('https://accounts.google.com')
      expect(companySignInStatus().needsOrg).toBe(true)
      expect(() => setDomainRule({ domain: 'acme.com', role: 'developer' })).toThrow(
        /name the organization/
      )
      const status = setDomainRule({ domain: 'acme.com', role: 'developer', org: 'acme.com' })
      expect(status.domainRules).toEqual([{ domain: 'acme.com', role: 'developer', org: 'acme.com' }])
    })

    it('refuses an organization on a provider that does not need one', async () => {
      await connect('https://id.acme.com')
      expect(() => setDomainRule({ domain: 'acme.com', role: 'developer', org: 'x' })).toThrow(
        /does not need an organization/
      )
    })
  })

  describe('opening administrator and owner logins', () => {
    const connect = (issuer: string) => {
      vi.mocked(fetchPublicJson).mockResolvedValueOnce(wellKnown(issuer))
      return connectProvider({ issuer, clientId: 'c', clientSecret: SECRET })
    }

    it('is off by default and can be turned on and off', async () => {
      await connect('https://id.acme.com')
      expect(companySignInStatus().openOwnerLogins).toBe(false)
      expect(setOpenOwnerLogins(true).openOwnerLogins).toBe(true)
      expect(readCompanySignIn().openOwnerLogins).toBe(true)
      expect(setOpenOwnerLogins(false).openOwnerLogins).toBe(false)
    })

    it('treats anything but a literal true as off', async () => {
      await connect('https://id.acme.com')
      expect(setOpenOwnerLogins('yes').openOwnerLogins).toBe(false)
      expect(setOpenOwnerLogins(1).openOwnerLogins).toBe(false)
    })

    it('keeps the choice across a re-connect of the provider', async () => {
      await connect('https://id.acme.com')
      setOpenOwnerLogins(true)
      await connect('https://id.acme.com')
      expect(companySignInStatus().openOwnerLogins).toBe(true)
    })
  })

  it('forgets the provider and its rules when removed', async () => {
    vi.mocked(fetchPublicJson).mockResolvedValueOnce(wellKnown('https://id.acme.com'))
    await connectProvider({ issuer: 'https://id.acme.com', clientId: 'c', clientSecret: SECRET })
    setDomainRule({ domain: 'acme.com', role: 'developer' })
    const status = removeProvider()
    expect(status).toMatchObject({ configured: false, domainRules: [] })
    expect(readFileSync(path.join(folder, '.socket-company-sign-in.json'), 'utf8')).not.toContain(
      SECRET
    )
  })
})
