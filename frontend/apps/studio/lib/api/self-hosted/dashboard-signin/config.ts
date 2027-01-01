// Managing company sign-in: what the owner sets, and what the page is allowed to see.
// The client secret never leaves the server; the page learns only that a provider is set.

import { discover } from './discovery'
import {
  clearCompanyWaiting,
  companyWaitingList,
  type CompanySignIn,
  type DomainRule,
  ensureCompanyStateFile,
  hasCompanyStateFile,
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
  /** Whether company sign-in may open an administrator or owner login (off by default) */
  openOwnerLogins: boolean
  /**
   * Provider accounts that have the address of an existing login and wait for an owner to say
   * whether they are the same person. The account is named only by a hash, never the subject.
   */
  waiting: { login: string; email: string; name: string; account: string; at: string }[]
  /**
   * True when a provider is set but the volume file that records which provider account opens which
   * login is gone. After a restore or move that did not carry the secrets volume, every company
   * login is unbound and the first account to sign in would take it, so the owner is warned.
   */
  bindingsLost: boolean
}

export function companySignInStatus(): CompanySignInStatus {
  const { provider, domainRules, openOwnerLogins } = readCompanySignIn()
  return {
    configured: !!provider,
    issuer: provider?.issuer ?? null,
    clientId: provider?.clientId ?? null,
    orgClaim: provider?.orgClaim ?? null,
    needsOrg: !!provider?.orgClaim,
    domainRules,
    openOwnerLogins: !!openOwnerLogins,
    waiting: provider ? companyWaitingList() : [],
    bindingsLost: !!provider && !hasCompanyStateFile(),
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
    ...(found.userinfoEndpoint ? { userinfoEndpoint: found.userinfoEndpoint } : {}),
    ...(found.orgClaim ? { orgClaim: found.orgClaim } : {}),
    discoveredAt: new Date().toISOString(),
  }
  const current = readCompanySignIn()
  // A re-connect of the SAME issuer (a rotated secret, a re-discovery) keeps the rules, the owner
  // choice and any waiting accounts. A DIFFERENT issuer starts fresh: the old rules would mean
  // something else, accounts waiting at the old provider are meaningless, and opening owner logins
  // is a deliberate choice the new provider has not earned, so it goes back off.
  const sameIssuer =
    current.provider?.issuer === provider.issuer && current.provider?.orgClaim === provider.orgClaim
  if (!sameIssuer) clearCompanyWaiting()
  writeCompanySignIn({
    provider,
    domainRules: sameIssuer ? current.domainRules : [],
    openOwnerLogins: sameIssuer ? current.openOwnerLogins : false,
  })
  // Make sure the bindings file exists now, so that its later absence means the volume was lost, not
  // that nobody has signed in yet.
  ensureCompanyStateFile()
  return companySignInStatus()
}

/** Turn on or off whether company sign-in may open an administrator or owner login. */
export function setOpenOwnerLogins(on: unknown): CompanySignInStatus {
  const state = readCompanySignIn()
  writeCompanySignIn({ ...state, openOwnerLogins: on === true })
  return companySignInStatus()
}

/**
 * True when company sign-in is set up and may not open an administrator or owner login (the owner
 * option is off). In that state a passwordless (company-only) account must not gain an elevated
 * role, because company sign-in would then send it to a password it does not have.
 */
export function companyOwnerLoginsBlocked(): boolean {
  const { provider, openOwnerLogins } = readCompanySignIn()
  return !!provider && !openOwnerLogins
}

export function removeProvider(): CompanySignInStatus {
  // With no provider there is nothing for a held account to be let in to, so drop the waiting list.
  clearCompanyWaiting()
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
