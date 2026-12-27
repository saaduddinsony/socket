// Managing company sign-in: what the owner sets, and what the page is allowed to see.
// The client secret never leaves the server; the page learns only that a provider is set.

import { discover } from './discovery'
import {
  type CompanySignIn,
  type DomainRule,
  type Provider,
  readCompanySignIn,
  writeCompanySignIn,
} from './store'
import { SettingsError } from '../project-settings'

/** What the owner's settings page may see. Never the client secret. */
export type CompanySignInStatus = {
  configured: boolean
  issuer: string | null
  clientId: string | null
  /** The address must belong to this organization for a domain rule to apply, when set */
  orgClaim: 'hd' | 'tid' | null
  /** True when a domain rule for this provider must also name an organization */
  needsOrg: boolean
  domainRules: DomainRule[]
}

export function companySignInStatus(): CompanySignInStatus {
  const { provider, domainRules } = readCompanySignIn()
  return {
    configured: !!provider,
    issuer: provider?.issuer ?? null,
    clientId: provider?.clientId ?? null,
    orgClaim: provider?.orgClaim ?? null,
    needsOrg: !!provider?.orgClaim,
    domainRules,
  }
}

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '')

export async function connectProvider(input: {
  issuer?: unknown
  clientId?: unknown
  clientSecret?: unknown
}): Promise<CompanySignInStatus> {
  const clientId = text(input.clientId)
  const clientSecret = text(input.clientSecret)
  if (!clientId) throw new SettingsError('Enter the client id from the provider.')
  if (clientSecret.length < 8) throw new SettingsError('Enter the client secret from the provider.')

  const found = await discover(text(input.issuer))
  const provider: Provider = {
    issuer: found.issuer,
    clientId,
    clientSecret,
    authorizationEndpoint: found.authorizationEndpoint,
    tokenEndpoint: found.tokenEndpoint,
    jwksUri: found.jwksUri,
    ...(found.orgClaim ? { orgClaim: found.orgClaim } : {}),
    discoveredAt: new Date().toISOString(),
  }
  const current = readCompanySignIn()
  // Domain rules are kept only while the provider stays the same; a different issuer or a change
  // in whether it needs an organization would make the old rules mean something else.
  const keepRules =
    current.provider?.issuer === provider.issuer && current.provider?.orgClaim === provider.orgClaim
  writeCompanySignIn({ provider, domainRules: keepRules ? current.domainRules : [] })
  return companySignInStatus()
}

export function removeProvider(): CompanySignInStatus {
  writeCompanySignIn({ domainRules: [] })
  return companySignInStatus()
}

const DOMAIN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/

export function setDomainRule(input: {
  domain?: unknown
  role?: unknown
  org?: unknown
}): CompanySignInStatus {
  const state = readCompanySignIn()
  if (!state.provider) throw new SettingsError('Connect a provider before adding a domain rule.')

  const domain = text(input.domain).toLowerCase().replace(/^@/, '')
  if (!DOMAIN.test(domain)) throw new SettingsError('Enter a domain like acme.com.')

  const role = input.role
  if (role !== 'read_only' && role !== 'developer') {
    throw new SettingsError(
      'A domain rule can grant the Read-only or Developer role only. Higher roles are given by invitation.'
    )
  }

  const org = text(input.org)
  if (state.provider.orgClaim) {
    if (!org) {
      throw new SettingsError(
        'This provider lets anyone sign up, so the rule must also name the organization it checks.'
      )
    }
  } else if (org) {
    throw new SettingsError('This provider does not need an organization on a domain rule.')
  }

  const rule: DomainRule = { domain, role, ...(org ? { org } : {}) }
  const domainRules = [...state.domainRules.filter((existing) => existing.domain !== domain), rule]
  writeCompanySignIn({ ...state, domainRules })
  return companySignInStatus()
}

export function removeDomainRule(domainInput: unknown): CompanySignInStatus {
  const state = readCompanySignIn()
  const domain = text(domainInput).toLowerCase().replace(/^@/, '')
  const domainRules = state.domainRules.filter((rule) => rule.domain !== domain)
  writeCompanySignIn({ ...state, domainRules })
  return companySignInStatus()
}

export type { CompanySignIn }
